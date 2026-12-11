// `pitroom mcp`: Pitroom as a Model Context Protocol server over stdio, so an agent that speaks MCP (Cursor, Claude
// Desktop, Gemini CLI, Codex, …) can call it as tools instead of running shell commands and reading skills.
//
// Every tool runs the matching `pitroom` command in a child process and returns its text, so the tools and the CLI
// cannot drift apart and every rule of the CLI (permission profiles, the git guard, isolation, snapshots) applies
// unchanged. A run is started in the background and waited for up to `waitSeconds` (with progress notifications
// while it waits, when the client asks for them); a longer one comes back as "still running" with its id, and
// `pitroom_wait` collects it. A client that cancels a request stops what the request started. The runs are also
// resources, and a few prompts say how to use Pitroom.
//
// Two kinds of client are served. One opens with `initialize` (protocol 2025-11-25 and before). The other (2026-07-28)
// has no handshake: each request names its protocol version and the client's capabilities in `_meta`, the client may
// ask `server/discover` first, and every result says `resultType`. A client of that kind that takes tasks
// (`io.modelcontextprotocol/tasks`) gets a task for a call whose runs are still going (mcp-tasks.ts). On stdio, messages are one JSON object per line on stdin and
// stdout; nothing else is ever written to stdout (logs go to stderr). `pitroom mcp --http` (mcp-http.ts) serves the
// same protocol over HTTP on 127.0.0.1; this file holds the part both share.
import readline from 'node:readline';
import { VERSION } from '../core/run.js';
import { RpcError, getPrompt, listPrompts, listResources, readResource, resourceTemplates } from './mcp-extras.js';
import { SKILLS_EXTENSION, getSkill, isSkillUri, listSkills, readSkillFile, servesSkills } from './mcp-skills.js';
import { type Ctx, type Json, ToolError } from './mcp-support.js';
import { TASKS_EXTENSION, cancelTask, getTask, taskIdFor } from './mcp-tasks.js';
import { TOOLS } from './mcp-tools.js';
import { subscribe, unsubscribe, unwatch, watch } from './mcp-watch.js';

/** Versions a client agrees on in `initialize`, newest first. */
const PROTOCOLS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
/** Versions without the handshake. */
export const STATELESS = ['2026-07-28'];
const META = 'io.modelcontextprotocol/';
const SERVER_INFO = { name: 'pitroom', title: 'Pitroom', version: VERSION };
const UNSUPPORTED_VERSION = -32022;
/** How long a stateless client may keep a result (ms): the tools and prompts change only with Pitroom, the runs all the time. */
const CACHE_MS: Record<string, number> = {
  'server/discover': 300_000,
  'tools/list': 300_000,
  'prompts/list': 300_000,
  'resources/templates/list': 300_000,
  'resources/list': 0,
  'resources/read': 0,
};

const INSTRUCTIONS = [
  'Pitroom hands bounded work to cheaper worker agents and returns a verified answer, the exact diff and a cost receipt. You decide, verify and answer.',
  'Use pitroom_run with mode "read" for research and locating code, mode "isolate" for code changes (the worker edits a copy; check it with pitroom_review, then pitroom_apply or pitroom_discard); pitroom_run with "tasks" for independent tasks in parallel; pitroom_info (topic history) finds an earlier answer before you ask again.',
  'A run can take minutes: pitroom_run waits up to waitSeconds, then returns the run id as "still running"; call pitroom_wait with it. A result that is still running also carries a "Live view" address (the dashboard, started for you): open it in your app\'s built-in browser pane if it has one, else give it to the user.',
  'Pitroom\'s skills (using-pitroom, pitroom-research, pitroom-implement, pitroom-review, pitroom-crew, pitroom-debugging, pitroom-tdd and more) say when to delegate and how to check what comes back: if you have them, use the matching one alongside these tools; if not, the prompts of the same names hold them.',
  'It is optional: for a small task you can do yourself, skip it.',
].join(' ');

const log = (msg: string): void => void process.stderr.write(`pitroom mcp: ${msg}\n`);

/** Where messages for the client go (stdout, or the open event stream of an HTTP request). */
export type Notify = (msg: Json) => void;

/** One request being served: its cancel switch and the progress it may report. */
interface Inflight {
  abort: AbortController;
  ctx: Ctx;
}

/** One client's connection: the requests it has in flight (a cancel names a request id, which is only unique per client). */
export interface Session {
  inflight: Map<string | number, Inflight>;
  /** Runs the client subscribed to, with the state it last heard of (see mcp-watch.ts). */
  subscriptions: Map<string, string>;
  /** The newest run the client heard of. */
  newestRun?: string;
  /** Where messages the client did not ask for go: stdout, or an HTTP client's open event stream. */
  push?: Notify;
}
/** A new session, told about runs from now on. */
export function newSession(): Session {
  const session: Session = { inflight: new Map(), subscriptions: new Map() };
  watch(session);
  return session;
}

/** Ends the waiting of what a session has in flight (its client ended it, or the server stops); the runs go on. */
export function endSession(session: Session): void {
  for (const { abort } of session.inflight.values()) abort.abort('closed');
  unwatch(session);
  session.push = undefined;
}

/** Progress for one request, only when the client sent a progress token with it. */
export function progressToken(params: unknown): string | number | undefined {
  const meta = params && typeof params === 'object' ? (params as Json)._meta : undefined;
  const token = meta && typeof meta === 'object' ? (meta as Json).progressToken : undefined;
  return typeof token === 'string' || typeof token === 'number' ? token : undefined;
}

const metaOf = (params: Json): Json => (params._meta && typeof params._meta === 'object' && !Array.isArray(params._meta) ? (params._meta as Json) : {});

/** The protocol version a stateless request names, or undefined for a client that opened with `initialize`. */
export function requestVersion(params: unknown): string | undefined {
  const v = params && typeof params === 'object' ? metaOf(params as Json)[`${META}protocolVersion`] : undefined;
  return typeof v === 'string' ? v : undefined;
}

const clientCaps = (params: Json): Json => {
  const caps = metaOf(params)[`${META}clientCapabilities`];
  return caps && typeof caps === 'object' && !Array.isArray(caps) ? (caps as Json) : {};
};

/** Whether a stateless request's client takes tasks. */
function takesTasks(params: Json): boolean {
  const ext = clientCaps(params).extensions;
  return !!ext && typeof ext === 'object' && TASKS_EXTENSION in ext;
}

/** What a stateless request's client can answer for its user: form elicitation (an empty `elicitation` means form too). */
function inputFor(params: Json): Ctx['input'] {
  const e = clientCaps(params).elicitation;
  if (!e || typeof e !== 'object' || (Object.keys(e).length && !('form' in e))) return undefined;
  const responses = params.inputResponses && typeof params.inputResponses === 'object' && !Array.isArray(params.inputResponses) ? (params.inputResponses as Json) : undefined;
  return { responses, state: typeof params.requestState === 'string' ? params.requestState : undefined };
}

function contextFor(params: Json, abort: AbortController, notify: Notify): Ctx {
  const token = progressToken(params);
  let n = 0;
  return {
    tasks: requestVersion(params) !== undefined && takesTasks(params),
    input: requestVersion(params) !== undefined ? inputFor(params) : undefined,
    signal: abort.signal,
    progress: (message) => {
      if (token === undefined || abort.signal.aborted) return;
      notify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: ++n, message } });
    },
  };
}

async function dispatch(method: string, params: Json, ctx: Ctx, session: Session): Promise<Json> {
  switch (method) {
    case 'initialize': {
      const asked = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      return {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: { listChanged: false }, resources: { listChanged: true, subscribe: true }, prompts: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      };
    }
    case 'server/discover':
      // no subscriptions/listen here: a stateless client asks again (resources/list is never cached)
      return {
        supportedVersions: STATELESS,
        capabilities: { tools: { listChanged: false }, resources: {}, prompts: { listChanged: false }, extensions: { [TASKS_EXTENSION]: {}, ...(servesSkills() ? { [SKILLS_EXTENSION]: {} } : {}) } },
        instructions: INSTRUCTIONS,
      };
    case 'tasks/get':
      return getTask(params.taskId, ctx.signal);
    case 'tasks/cancel':
      return cancelTask(params.taskId);
    case 'tasks/update':
      return {}; // a Pitroom task never asks for input
    case 'ping':
      return {};
    case 'tools/list':
      return { tools: TOOLS.map(({ name, title, description, inputSchema, annotations }) => ({ name, title, description, inputSchema, annotations })) };
    case 'tools/call': {
      const tool = TOOLS.find((t) => t.name === params.name);
      if (!tool) throw new RpcError(-32602, `unknown tool: ${String(params.name)}`);
      const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments) ? (params.arguments as Json) : {};
      try {
        const r = await tool.call(args, ctx);
        if (r.input) return { resultType: 'input_required', inputRequests: r.input.requests, requestState: r.input.state };
        if (r.task) {
          // the runs may have ended since: then the result itself, as if the call had waited
          const task = await getTask(taskIdFor(r.task), ctx.signal);
          return task.status === 'completed' ? (task.result as Json) : { ...task, resultType: 'task' };
        }
        return { content: [{ type: 'text', text: r.text }], isError: r.isError === true };
      } catch (e) {
        if (e instanceof ToolError) return { content: [{ type: 'text', text: e.message }], isError: true };
        log(`${tool.name} failed: ${(e as Error).stack ?? e}`);
        return { content: [{ type: 'text', text: `pitroom: ${(e as Error).message}` }], isError: true };
      }
    }
    case 'resources/list':
      return listResources();
    case 'resources/templates/list':
      return resourceTemplates();
    case 'resources/read':
      if (typeof params.uri !== 'string') throw new RpcError(-32602, '"uri" is required');
      return isSkillUri(params.uri) ? readSkillFile(params.uri) : readResource(params.uri, ctx);
    case 'resources/subscribe':
      subscribe(session, params.uri);
      return {};
    case 'resources/unsubscribe':
      unsubscribe(session, params.uri);
      return {};
    case 'skills/list':
      return listSkills();
    case 'skills/get':
      return getSkill(params.uri);
    case 'prompts/list':
      return listPrompts();
    case 'prompts/get':
      return getPrompt(params.name, params.arguments);
    default:
      throw new RpcError(-32601, `method not found: ${method}`);
  }
}

/** A stateless client's result: its `resultType`, the server's name, and for a list how long it may be kept. */
function stamp(method: string, result: Json): Json {
  const out: Json = { resultType: 'complete', ...result, _meta: { ...metaOf(result), [`${META}serverInfo`]: SERVER_INFO } };
  // a result that says how long it keeps (a skill, the same for everyone) keeps that
  if (method in CACHE_MS && !('ttlMs' in result)) Object.assign(out, { ttlMs: CACHE_MS[method], cacheScope: 'private' });
  return out;
}

/** The client no longer wants the answer to a request: end what it started, and send nothing back. */
function cancel(session: Session, params: Json): void {
  const id = params.requestId;
  if (typeof id !== 'string' && typeof id !== 'number') return;
  session.inflight.get(id)?.abort.abort('cancelled');
}

/** One incoming message: a response to send back, or nothing (a notification, or a cancelled request). */
async function handle(session: Session, msg: unknown, notify: Notify): Promise<Json | undefined> {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'invalid request' } };
  const m = msg as Json;
  if (typeof m.method !== 'string') return undefined; // a response from the client: nothing to do
  const params = m.params && typeof m.params === 'object' && !Array.isArray(m.params) ? (m.params as Json) : {};
  if (m.method === 'notifications/cancelled') {
    cancel(session, params);
    return undefined;
  }
  // a request has a string or number id; a null id is treated like a notification (JSON-RPC discourages it)
  const isRequest = typeof m.id === 'string' || typeof m.id === 'number';
  const version = requestVersion(params);
  if (version !== undefined && !STATELESS.includes(version) && m.method !== 'server/discover') {
    if (!isRequest) return undefined;
    const data = { supported: STATELESS, requested: version };
    return { jsonrpc: '2.0', id: m.id, error: { code: UNSUPPORTED_VERSION, message: `unsupported protocol version: ${version}`, data } };
  }
  const stateless = version !== undefined || m.method === 'server/discover';
  const abort = new AbortController();
  const entry: Inflight = { abort, ctx: contextFor(params, abort, notify) };
  if (isRequest) session.inflight.set(m.id as string | number, entry);
  try {
    const result = await dispatch(m.method, params, entry.ctx, session);
    if (abort.signal.aborted && abort.signal.reason === 'cancelled') return undefined;
    return isRequest ? { jsonrpc: '2.0', id: m.id, result: stateless ? stamp(m.method, result) : result } : undefined;
  } catch (e) {
    if (!isRequest || (abort.signal.aborted && abort.signal.reason === 'cancelled')) return undefined;
    let code = e instanceof RpcError ? e.code : -32603;
    if (stateless && code === -32002) code = -32602; // 2026-07-28: an unknown resource is invalid params
    return { jsonrpc: '2.0', id: m.id, error: { code, message: (e as Error).message } };
  } finally {
    if (isRequest && session.inflight.get(m.id as string | number) === entry) session.inflight.delete(m.id as string | number);
  }
}

/** One parsed payload (a message or a batch): what to send back, or nothing when it held no request. */
export async function handlePayload(session: Session, parsed: unknown, notify: Notify): Promise<Json | Json[] | undefined> {
  if (Array.isArray(parsed)) {
    const replies = (await Promise.all(parsed.map((m) => handle(session, m, notify)))).filter((r): r is Json => !!r);
    return replies.length ? replies : undefined;
  }
  return handle(session, parsed, notify);
}

export const parseError = (): Json => ({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });

/** Serves MCP on stdin/stdout until the client closes the pipe. */
export async function serveMcp(): Promise<number> {
  // a client that went away mid-run leaves a closed pipe: the writes then fail, which is not worth a crash
  process.stdout.on('error', () => {});
  const send: Notify = (msg) => void process.stdout.write(`${JSON.stringify(msg)}\n`);
  const session = newSession();
  session.push = send;
  const rl = readline.createInterface({ input: process.stdin });
  const pending = new Set<Promise<void>>();
  const handleLine = async (line: string): Promise<void> => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      send(parseError());
      return;
    }
    const reply = await handlePayload(session, parsed, send);
    if (reply) send(reply as Json);
  };
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const p = handleLine(line).catch((e) => log(String((e as Error).stack ?? e)));
    pending.add(p);
    void p.finally(() => pending.delete(p));
  });
  await new Promise<void>((resolve) => rl.once('close', resolve));
  unwatch(session);
  // a client that sent its requests and closed the pipe (`printf … | pitroom mcp`) still gets the answers
  await Promise.allSettled([...pending]);
  return 0;
}
