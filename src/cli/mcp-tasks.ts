// MCP Tasks (the `io.modelcontextprotocol/tasks` extension of protocol 2026-07-28): a tool call that would wait for
// runs comes back at once as a task, and the client polls `tasks/get` until the runs end.
//
// A task is not kept anywhere: its id names the runs (`run:<id>,<id>`) or the crew (`group:<name>`), and every
// `tasks/get` reads their records from disk, as `pitroom wait` does. So a task outlives the server process and the
// client's connection, and two servers answer for the same task alike. The finished result is what the tool call
// would have returned had it waited (the same `pitroom wait` text).
import { groupIds } from '../core/group.js';
import { progress } from '../core/report.js';
import { type RunMeta, TERMINAL, freshMeta } from '../core/store.js';
import { RpcError } from './mcp-extras.js';
import { type Json, MAX_TASKS, asResult, pit } from './mcp-support.js';

export const TASKS_EXTENSION = 'io.modelcontextprotocol/tasks';
/** How often a client should ask: a worker run takes seconds to minutes. */
const POLL_MS = 3000;
const RUN_ID = /^\d{8}-\d{6}-[0-9a-f]{4}$/;

/** What a task stands for: some runs, or every run of a crew. */
export type TaskTarget = { runs: string[] } | { group: string };

export const taskIdFor = (t: TaskTarget): string => ('group' in t ? `group:${t.group}` : `run:${t.runs.join(',')}`);

/** The target a task id names; an id that names nothing Pitroom knows is an invalid-params error. */
export function parseTaskId(taskId: unknown): TaskTarget {
  if (typeof taskId !== 'string' || taskId.length > 4000) throw new RpcError(-32602, '"taskId" is required');
  if (taskId.startsWith('group:')) {
    const group = taskId.slice(6);
    if (group && group.length <= 200 && groupIds(group).length) return { group };
  } else if (taskId.startsWith('run:')) {
    const runs = taskId.slice(4).split(',');
    if (runs.length <= MAX_TASKS && runs.every((id) => RUN_ID.test(id))) return { runs };
  }
  throw new RpcError(-32602, `unknown task: ${taskId.slice(0, 100)}`);
}

function metas(t: TaskTarget): RunMeta[] {
  const ids = 'group' in t ? groupIds(t.group) : t.runs;
  try {
    return ids.map((id) => freshMeta(id));
  } catch {
    throw new RpcError(-32602, `unknown task: ${taskIdFor(t)}`);
  }
}

/** `tasks/get`: the task's state now; once every run has ended, the report the tool call would have returned. */
export async function getTask(taskId: unknown, signal?: AbortSignal): Promise<Json> {
  const target = parseTaskId(taskId);
  const runs = metas(target);
  const going = runs.filter((m) => !TERMINAL.includes(m.state));
  const task: Json = {
    taskId: taskIdFor(target),
    createdAt: runs.map((m) => m.startedAt).sort()[0] ?? new Date().toISOString(),
    lastUpdatedAt: new Date().toISOString(),
    ttlMs: null, // the records stay until the user prunes their history
    pollIntervalMs: POLL_MS,
  };
  if (going.length) {
    const lines = going.map((m) => progress(m).replace(/^pitroom\s+/, ''));
    const more = lines.length > 3 ? `\n… and ${lines.length - 3} more` : '';
    return { ...task, status: 'working', statusMessage: lines.slice(0, 3).join('\n') + more };
  }
  if (runs.every((m) => m.state === 'stopped')) return { ...task, status: 'cancelled', statusMessage: 'stopped' };
  const args = 'group' in target ? ['wait', '-g', target.group, '--timeout', '5'] : ['wait', ...target.runs, '--timeout', '5'];
  const r = asResult(await pit(args, 60_000, signal));
  return { ...task, status: 'completed', result: { resultType: 'complete', content: [{ type: 'text', text: r.text }], isError: r.isError === true } };
}

/** `tasks/cancel`: stops the runs (they end as "stopped", and the task as cancelled). */
export async function cancelTask(taskId: unknown): Promise<Json> {
  const target = parseTaskId(taskId);
  const r = await pit('group' in target ? ['stop', '-g', target.group] : ['stop', ...target.runs], 30_000);
  if (r.code !== 0 && r.code !== 1) throw new RpcError(-32603, r.err || r.out || 'could not stop the task');
  return {};
}
