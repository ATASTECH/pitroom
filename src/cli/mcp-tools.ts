// The tools `pitroom mcp` offers. Each one runs the matching `pitroom` command (see mcp-support.ts), so they cannot
// drift from the CLI and every rule of the CLI applies unchanged. Their definitions sit in the client's context for
// the whole session, so they are kept few and short: parallel work is `pitroom_run` with `tasks`, and everything
// that only reports (runs, history, statistics, savings, models, cooldowns, config, doctor) is one `pitroom_info`.
import { applyWithConsent } from './mcp-confirm.js';
import { DEFAULT_WAIT, MAX_TASKS, MAX_WAIT, type Json, type Tool, ToolError, bool, ensureDash, oneOf, plain, since, startAndWait, startCrew, str, strs, waitFor, waitSeconds, withLiveView, workerFlags } from './mcp-support.js';

const WORKER_PROPS = {
  worker: { type: 'string', description: 'Worker "backend[:model]", e.g. "opencode", "claude:haiku".' },
  model: { type: 'string', description: 'Model for that worker.' },
  tier: { type: 'string', description: 'cheap, standard or capable (from the config).' },
  effort: { type: 'string', description: 'low, medium, high, xhigh.' },
  dir: { type: 'string', description: 'Project directory (default: the server\'s).' },
  files: { type: 'array', items: { type: 'string' }, description: 'Files to attach.' },
  verify: { type: 'string', description: 'Command run afterwards, e.g. "npm test".' },
  link: { type: 'array', items: { type: 'string' }, description: 'Ignored dirs to link into an isolated copy, e.g. ["node_modules"].' },
  web: { type: 'boolean', description: 'Allow web tools.' },
  group: { type: 'string', description: 'Group name for related runs.' },
};
const WAIT_PROP = { waitSeconds: { type: 'number', description: `Seconds before returning "still running" (default ${DEFAULT_WAIT}, max ${MAX_WAIT}).` } };
const RUN_ID = { type: 'string', description: 'Run id, or "last".' };

const READ_ONLY = { readOnlyHint: true, openWorldHint: false };

/** What `pitroom_info` can report, and which of its options each topic takes. */
const TOPICS: Record<string, string[]> = {
  runs: ['running', 'group'],
  history: ['text', 'state', 'model', 'since', 'limit'],
  stats: ['since'],
  savings: ['since', 'perModel'],
  models: ['worker', 'all'],
  prices: ['worker'],
  cooldown: [],
  config: [],
  doctor: [],
};

function infoArgs(topic: string, a: Json): { args: string[]; timeoutMs?: number } {
  const allowed = TOPICS[topic]!;
  const stray = Object.keys(a).filter((k) => k !== 'topic' && a[k] !== undefined && a[k] !== null && !allowed.includes(k));
  if (stray.length) throw new ToolError(`${stray.map((k) => `"${k}"`).join(', ')} ${stray.length > 1 ? 'do' : 'does'} not go with topic "${topic}" (${allowed.length ? `it takes ${allowed.join(', ')}` : 'it takes no options'})`);
  const group = str(a, 'group');
  const worker = str(a, 'worker');
  switch (topic) {
    case 'runs':
      // a group's runs all (status lists every one; ls shows the latest 20)
      return { args: group ? ['status', '-g', group] : ['ls', ...(bool(a, 'running') ? ['--running'] : [])] };
    case 'history': {
      const limit = a.limit;
      if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > 200)) throw new ToolError('"limit" must be a whole number from 1 to 200');
      const text = str(a, 'text');
      const state = str(a, 'state');
      const model = str(a, 'model');
      return { args: ['history', ...since(a), ...(state ? ['--state', state] : []), ...(model ? ['--model', model] : []), ...(limit ? ['--limit', String(limit)] : []), ...(text ? ['--', text] : [])] };
    }
    case 'stats':
      return { args: ['history', 'stats', ...since(a)] };
    case 'savings':
      return { args: ['savings', ...since(a), ...(bool(a, 'perModel') ? ['--models'] : [])] };
    case 'prices':
      return { args: ['prices', ...(worker ? ['--', worker] : [])] };
    case 'models':
      return { args: ['models', ...(worker ? [worker] : []), ...(bool(a, 'all') ? ['--all'] : [])] };
    case 'doctor':
      return { args: ['doctor'], timeoutMs: 120_000 };
    case 'cooldown':
    case 'config':
      return { args: [topic] };
    default:
      throw new Error(`topic "${topic}" has no command`); // a TOPICS entry without a case here
  }
}

export const TOOLS: Tool[] = [
  {
    name: 'pitroom_run',
    title: 'Run a worker',
    description:
      'Hand a bounded task to a cheaper worker agent. mode "read" (default): read-only research, an answer with verified file:line references. "isolate": the worker edits a private copy and you get the exact diff (then pitroom_review, pitroom_apply or pitroom_discard). "write": edits the working tree (undo: pitroom_revert). "tasks" or "scopes" run workers in parallel (read or isolate). Returns the report(s) and a receipt (a read question asked before on the same code comes back cached), or "still running" for pitroom_wait. The using-pitroom skill (or prompt) says when and how to delegate. Cancelling the call stops the run.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'What to do, with the context the worker needs.' },
        tasks: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: MAX_TASKS, description: 'Or independent tasks, one worker each.' },
        scopes: { type: 'array', items: { type: 'string' }, description: 'Or "task" per part ({scope}): paths that do not overlap, or "src/*/".' },
        mode: { type: 'string', enum: ['read', 'isolate', 'write'] },
        continue: { type: 'string', description: 'A finished run to follow up in the same worker session.' },
        inPlace: { type: 'boolean', description: 'Read: read the directory itself, not a snapshot without secret-looking files.' },
        audit: { type: 'boolean', description: 'Read: have another worker re-check the answer (each one, with tasks).' },
        fresh: { type: 'boolean', description: 'Read: ask a worker even if this question was answered on the same code.' },
        ...WORKER_PROPS,
        ...WAIT_PROP,
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async call(a, ctx) {
      const task = str(a, 'task');
      const tasks = strs(a, 'tasks').filter((t) => t.trim());
      if (!task && !tasks.length) throw new ToolError('give "task" (or "tasks" for parallel work)');
      if (task && tasks.length) throw new ToolError('give "task" or "tasks", not both');
      const mode = oneOf(a, 'mode', ['read', 'isolate', 'write'], 'read');
      const flags = mode === 'isolate' ? ['-i'] : mode === 'write' ? ['-w'] : [];
      if (mode === 'read') {
        if (bool(a, 'inPlace')) flags.push('--in-place');
        if (bool(a, 'audit')) flags.push('--audit');
        if (bool(a, 'fresh')) flags.push('--fresh');
      }
      const follow = str(a, 'continue');
      const scopes = strs(a, 'scopes').filter((t) => t.trim());
      if (scopes.length) {
        if (!task) throw new ToolError('"scopes" splits one "task" over parts of the project: give "task", not "tasks"');
        if (mode === 'write') throw new ToolError('parallel workers never write in place: use mode "isolate" (each gets its own copy)');
        if (follow) throw new ToolError('"continue" follows up one run: drop "scopes"');
        return startCrew([...flags, ...scopes.flatMap((sc) => ['--over', sc]), ...workerFlags(a)], [task], waitSeconds(a), ctx);
      }
      if (tasks.length) {
        if (tasks.length > MAX_TASKS) throw new ToolError(`at most ${MAX_TASKS} tasks at once: start the rest when these are done`);
        if (mode === 'write') throw new ToolError('parallel workers never write in place: use mode "isolate" (each gets its own copy)');
        if (follow) throw new ToolError('"continue" follows up one run: give "task"');
        return startCrew([...flags, ...workerFlags(a)], tasks, waitSeconds(a), ctx);
      }
      if (follow) flags.push('--continue', follow);
      return startAndWait(['run', ...flags, ...workerFlags(a)], waitSeconds(a), ctx, task);
    },
  },
  {
    name: 'pitroom_wait',
    title: 'Wait for runs',
    description: 'Wait for runs that came back "still running" and return their reports.',
    inputSchema: { type: 'object', properties: { runs: { type: 'array', items: { type: 'string' } }, group: { type: 'string' }, ...WAIT_PROP } },
    annotations: READ_ONLY,
    async call(a, ctx) {
      const runs = strs(a, 'runs');
      const group = str(a, 'group');
      if (!runs.length && !group) throw new ToolError('give "runs" or "group"');
      const result = await waitFor(runs, waitSeconds(a), ctx, runs.length ? undefined : group);
      // still running: say where to watch it (the dashboard is started if it is not up)
      return withLiveView(result, result.text.includes('Not finished yet') ? await ensureDash() : undefined);
    },
  },
  {
    name: 'pitroom_show',
    title: 'Show a run',
    description: 'A run\'s report (live progress while it runs); patch: the exact diff; full: the untruncated answer.',
    inputSchema: { type: 'object', properties: { run: RUN_ID, patch: { type: 'boolean' }, full: { type: 'boolean' } } },
    annotations: READ_ONLY,
    async call(a, ctx) {
      const run = str(a, 'run') ?? 'last';
      return plain(['show', run, ...(bool(a, 'patch') ? ['--patch'] : bool(a, 'full') ? ['--full'] : [])], ctx);
    },
  },
  {
    name: 'pitroom_info',
    title: 'Pitroom information',
    description:
      'Reports, changing nothing. topic: runs (latest runs; running, group), history (search earlier answers before asking again; text, state, model, since, limit), stats (success rate, time, tokens, audits per worker; since), savings (since, perModel), models (a backend\'s models and costs; worker, all), prices (USD per 1M tokens: the primary the savings are measured against, and each worker in use or the one named; worker), cooldown (rate-limited models being skipped), config, doctor (setup check).',
    inputSchema: {
      type: 'object',
      properties: {
        topic: { type: 'string', enum: Object.keys(TOPICS) },
        text: { type: 'string' },
        state: { type: 'string' },
        model: { type: 'string' },
        since: { type: 'string', description: '7d, 30d, … or all.' },
        limit: { type: 'number' },
        running: { type: 'boolean' },
        group: { type: 'string' },
        worker: { type: 'string' },
        all: { type: 'boolean' },
        perModel: { type: 'boolean' },
      },
      required: ['topic'],
    },
    annotations: READ_ONLY,
    async call(a, ctx) {
      if (str(a, 'topic') === undefined) throw new ToolError(`"topic" is required: one of ${Object.keys(TOPICS).join(', ')}`);
      const topic = oneOf(a, 'topic', Object.keys(TOPICS), 'runs');
      const { args, timeoutMs } = infoArgs(topic, a);
      return plain(args, ctx, timeoutMs);
    },
  },
  {
    name: 'pitroom_review',
    title: 'Review a change',
    description: 'A read-only reviewer (another worker by default) judges a run\'s change or a commit range ("main..HEAD"): findings with severities and a SPEC / QUALITY verdict.',
    inputSchema: {
      type: 'object',
      properties: {
        run: RUN_ID,
        range: { type: 'string', description: 'Or a commit range "A..B".' },
        plan: { type: 'string', description: 'With range: the plan file it implements.' },
        worker: WORKER_PROPS.worker,
        tier: WORKER_PROPS.tier,
        dir: WORKER_PROPS.dir,
        group: WORKER_PROPS.group,
        ...WAIT_PROP,
      },
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async call(a, ctx) {
      const run = str(a, 'run');
      const range = str(a, 'range');
      if (!run === !range) throw new ToolError('give exactly one of "run" or "range"');
      const plan = str(a, 'plan');
      const flags = workerFlags(a, ['worker', 'tier', 'dir', 'group']);
      return startAndWait(['review', ...(range ? ['--range', range, ...(plan ? ['--plan', plan] : [])] : [run!]), ...flags], waitSeconds(a), ctx);
    },
  },
  {
    name: 'pitroom_audit',
    title: 'Audit an answer',
    description: 'Another worker re-checks a read run\'s answer: AGREE, PARTIAL or DISAGREE, with the disputed claims.',
    inputSchema: { type: 'object', properties: { run: RUN_ID, worker: WORKER_PROPS.worker, ...WAIT_PROP }, required: ['run'] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    async call(a, ctx) {
      const run = str(a, 'run', true)!;
      const worker = str(a, 'worker');
      return startAndWait(['audit', run, ...(worker ? ['-W', worker] : [])], waitSeconds(a), ctx);
    },
  },
  {
    name: 'pitroom_apply',
    title: 'Apply an isolated change',
    description: 'Land an isolated run\'s patch (or a group\'s, in order) on the working tree; checked first. A patch deleting files needs allowDelete: pass it only after checking the deletions were asked for.',
    inputSchema: { type: 'object', properties: { run: RUN_ID, group: { type: 'string' }, allowDelete: { type: 'boolean' } } },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async call(a, ctx) {
      const group = str(a, 'group');
      const run = str(a, 'run');
      if (!run && !group) throw new ToolError('give "run" or "group"');
      if (run && group) throw new ToolError('give "run" or "group", not both');
      // a patch that deletes files: the user is asked, where the client can ask (mcp-confirm.ts)
      if (ctx.input && !bool(a, 'allowDelete')) {
        const asked = await applyWithConsent(run, group, ctx);
        if (asked) return asked;
      }
      return plain(['apply', ...(group ? ['-g', group] : [run!]), ...(bool(a, 'allowDelete') ? ['--allow-delete'] : [])], ctx, 120_000);
    },
  },
  {
    name: 'pitroom_discard',
    title: 'Discard an isolated change',
    description: 'Drop an isolated run\'s private copy (the patch is kept).',
    inputSchema: { type: 'object', properties: { run: RUN_ID }, required: ['run'] },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async call(a, ctx) {
      return plain(['discard', str(a, 'run', true)!], ctx);
    },
  },
  {
    name: 'pitroom_revert',
    title: 'Undo an in-place change',
    description: 'Undo a mode "write" run\'s changes (refused if the files changed since).',
    inputSchema: { type: 'object', properties: { run: RUN_ID }, required: ['run'] },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    async call(a, ctx) {
      return plain(['revert', str(a, 'run', true)!], ctx, 120_000);
    },
  },
  {
    name: 'pitroom_stop',
    title: 'Stop runs',
    description: 'Stop a running or queued run, or a group; cooldowns: try rate-limited models again now.',
    inputSchema: { type: 'object', properties: { run: RUN_ID, group: { type: 'string' }, cooldowns: { type: 'boolean' } } },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async call(a, ctx) {
      const run = str(a, 'run');
      const group = str(a, 'group');
      if (bool(a, 'cooldowns')) {
        if (run || group) throw new ToolError('"cooldowns" goes alone');
        return plain(['cooldown', '--clear'], ctx);
      }
      if (!run && !group) throw new ToolError('give "run" or "group" (or "cooldowns": true)');
      if (run && group) throw new ToolError('give "run" or "group", not both');
      return plain(['stop', ...(run ? [run] : ['-g', group!])], ctx);
    },
  },
];
