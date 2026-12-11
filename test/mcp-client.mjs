// A client for `pitroom mcp` that speaks protocol 2026-07-28: no handshake, the version and the client's capabilities
// ride in each request's _meta. Shared by the tests of Tasks and of asking the user (elicitation).
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { CLI } from './helpers.mjs';

export const TASKS = 'io.modelcontextprotocol/tasks';

/** The _meta of a stateless request: `tasks` and `elicit` say what the client takes. */
export const meta = (tasks = true, version = '2026-07-28', elicit = false) => ({
  'io.modelcontextprotocol/protocolVersion': version,
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0' },
  'io.modelcontextprotocol/clientCapabilities': { ...(tasks ? { extensions: { [TASKS]: {} } } : {}), ...(elicit ? { elicitation: { form: {} } } : {}) },
});

export function connect(s, extra = {}) {
  const proc = spawn(process.execPath, [CLI, 'mcp'], { cwd: s.repo, env: { ...s.env, PWD: s.repo, ...extra }, stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  proc.stderr.on('data', (d) => (stderr += d));
  const waiting = new Map();
  readline.createInterface({ input: proc.stdout }).on('line', (l) => {
    const m = JSON.parse(l);
    waiting.get(m.id)?.(m);
    waiting.delete(m.id);
  });
  let n = 0;
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++n;
      const timer = setTimeout(() => reject(new Error(`no answer to ${method} (stderr: ${stderr})`)), 90_000);
      waiting.set(id, (m) => { clearTimeout(timer); resolve(m); });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  /** A stateless request: the protocol version and the client's capabilities ride in _meta. */
  const call = (method, params = {}, tasks = true, elicit = false) => rpc(method, { ...params, _meta: meta(tasks, '2026-07-28', elicit) });
  const close = () => new Promise((resolve) => { proc.once('close', resolve); proc.stdin.end(); });
  return { rpc, call, close };
}
