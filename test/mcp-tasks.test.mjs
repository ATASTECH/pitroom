// MCP protocol 2026-07-28 (no handshake; version and capabilities in each request's _meta) and the Tasks extension:
// a call whose run is still going comes back as a task, polled with tasks/get. A real server process, as in mcp.test.mjs.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import { test } from 'node:test';
import { CLI, sandbox } from './helpers.mjs';

const TASKS = 'io.modelcontextprotocol/tasks';
const RUN_ID = /\d{8}-\d{6}-[0-9a-f]{4}/;
const meta = (tasks = true, version = '2026-07-28') => ({
  'io.modelcontextprotocol/protocolVersion': version,
  'io.modelcontextprotocol/clientInfo': { name: 'test', version: '0' },
  'io.modelcontextprotocol/clientCapabilities': tasks ? { extensions: { [TASKS]: {} } } : {},
});

function connect(s, extra = {}) {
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
  const call = (method, params = {}, tasks = true) => rpc(method, { ...params, _meta: meta(tasks) });
  const close = () => new Promise((resolve) => { proc.once('close', resolve); proc.stdin.end(); });
  return { rpc, call, close };
}

/** Polls tasks/get until the task ends (as a client must, at the interval the task asks for, shortened here). */
async function settle(c, taskId) {
  for (let i = 0; i < 120; i++) {
    const r = (await c.call('tasks/get', { taskId })).result;
    if (['completed', 'failed', 'cancelled'].includes(r.status)) return r;
    await new Promise((res) => setTimeout(res, 500));
  }
  throw new Error(`task ${taskId} did not end`);
}

test('mcp 2026-07-28: server/discover names the version, the capabilities with the tasks extension, and the server', async () => {
  const c = connect(sandbox());
  try {
    const d = (await c.call('server/discover')).result;
    assert.deepEqual(d.supportedVersions, ['2026-07-28']);
    assert.deepEqual(d.capabilities.extensions, { [TASKS]: {} });
    assert.equal(d.capabilities.resources.subscribe, undefined, 'no resources/subscribe without a handshake');
    assert.equal(d.resultType, 'complete');
    assert.equal(d._meta['io.modelcontextprotocol/serverInfo'].name, 'pitroom');
    assert.match(d.instructions, /pitroom_run/);
    assert.equal(d.cacheScope, 'private');
    assert.equal(typeof d.ttlMs, 'number');

    const tools = (await c.call('tools/list')).result;
    assert.equal(tools.resultType, 'complete');
    assert.ok(tools.tools.some((t) => t.name === 'pitroom_run'));
    assert.equal((await c.call('resources/list')).result.ttlMs, 0, 'the runs change all the time');

    const missing = await c.call('resources/read', { uri: 'pitroom://run/20990101-000000-0000' });
    assert.equal(missing.error.code, -32602, 'an unknown resource is invalid params in 2026-07-28');

    const old = await c.rpc('tools/list', { _meta: meta(true, '2099-01-01') });
    assert.equal(old.error.code, -32022);
    assert.deepEqual(old.error.data, { supported: ['2026-07-28'], requested: '2099-01-01' });

    const init = await c.rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.equal(init.result.protocolVersion, '2025-11-25', 'a handshake client still agrees on a version');
    assert.equal(init.result.resultType, undefined, 'and gets the old result shape');
  } finally {
    await c.close();
  }
});

test('mcp tasks: a run still going comes back as a task; tasks/get says how it goes and then returns the report', async () => {
  const s = sandbox();
  const c = connect(s, { MOCK_ACTIONS: 'sleep:5;answer:SUMMARY: slow but done' });
  try {
    const started = (await c.call('tools/call', { name: 'pitroom_run', arguments: { task: 'slow one' } })).result;
    assert.equal(started.resultType, 'task');
    assert.match(started.taskId, /^run:\d{8}-\d{6}-[0-9a-f]{4}$/);
    assert.equal(started.status, 'working');
    assert.equal(started.ttlMs, null);
    assert.ok(started.pollIntervalMs > 0 && started.createdAt && started.lastUpdatedAt);

    const done = await settle(c, started.taskId);
    assert.equal(done.status, 'completed');
    assert.equal(done.result.resultType, 'complete');
    assert.equal(done.result.isError, false);
    assert.match(done.result.content[0].text, /SUMMARY: slow but done/);
    assert.match(done.result.content[0].text, new RegExp(started.taskId.slice(4)), 'the same report pitroom_wait gives');

    // a task is read from the run's record: a new server process answers for it too
    const other = connect(s);
    try {
      assert.equal((await other.call('tasks/get', { taskId: started.taskId })).result.status, 'completed');
    } finally {
      await other.close();
    }
    assert.equal((await c.call('tasks/update', { taskId: started.taskId, inputResponses: {} })).result.resultType, 'complete');
  } finally {
    await c.close();
  }
});

test('mcp tasks: a client without the extension, or a quick answer, gets the result itself; a task can be cancelled', async () => {
  const s = sandbox();
  const c = connect(s, { MOCK_ACTIONS: 'sleep:30;answer:SUMMARY: never' });
  const quick = connect(s, { MOCK_ACTIONS: 'answer:SUMMARY: quick' });
  try {
    const plain = (await quick.call('tools/call', { name: 'pitroom_run', arguments: { task: 'quick one' } })).result;
    assert.equal(plain.resultType, 'complete', 'done within the moment a task call waits');
    assert.match(plain.content[0].text, /SUMMARY: quick/);

    const noTasks = (await c.call('tools/call', { name: 'pitroom_run', arguments: { task: 'slow', waitSeconds: 1 } }, false)).result;
    assert.equal(noTasks.resultType, 'complete');
    assert.match(noTasks.content[0].text, /Not finished yet: call pitroom_wait/);
    await c.call('tools/call', { name: 'pitroom_stop', arguments: { run: RUN_ID.exec(noTasks.content[0].text)[0] } }, false);

    const started = (await c.call('tools/call', { name: 'pitroom_run', arguments: { task: 'slow two' } })).result;
    assert.equal(started.resultType, 'task');
    assert.equal((await c.call('tasks/cancel', { taskId: started.taskId })).result.resultType, 'complete');
    assert.equal((await settle(c, started.taskId)).status, 'cancelled');

    for (const taskId of ['run:not-a-run', 'group:no-such-group', 'other', 42]) {
      assert.equal((await c.call('tasks/get', { taskId })).error.code, -32602, String(taskId));
    }
  } finally {
    await c.close();
    await quick.close();
  }
});
