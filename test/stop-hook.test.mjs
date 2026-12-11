// `pitroom hook-stop`: Claude Code's Stop hook. A run records the Claude Code session it was started from
// (CLAUDE_CODE_SESSION_ID); before that session's agent ends its turn, it hears once of runs still going and of
// isolated changes it neither applied nor discarded.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { root, sandbox } from './helpers.mjs';

const SESSION = '5c7b61c6-9802-44c5-88d4-f16845f48bc1';
const OTHER = '0e5f3c55-1111-4c2e-9a7d-000000000000';
const idOf = (r) => /run (\d{8}-\d{6}-[0-9a-f]{4})/.exec(r.stdout)[1];

/** The hook as Claude Code runs it: the event on stdin; the reminder, if any, as additionalContext. */
function stop(s, event) {
  const r = s.run(['hook-stop'], {}, JSON.stringify({ hook_event_name: 'Stop', session_id: SESSION, stop_hook_active: false, ...event }));
  assert.equal(r.status, 0, 'never fails the host');
  if (!r.stdout) return '';
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'Stop');
  assert.equal(out.decision, undefined, 'never blocks: the agent decides');
  return out.hookSpecificOutput.additionalContext;
}

test('hook-stop: an isolated change left neither applied nor discarded is mentioned once; other sessions and a landed one are not', () => {
  const s = sandbox();
  const session = { CLAUDE_CODE_SESSION_ID: SESSION };
  const left = idOf(s.run(['run', '-i', 'change it'], { ...session, MOCK_ACTIONS: 'append:app.txt:x;answer:SUMMARY: ok' }));
  const applied = idOf(s.run(['run', '-i', 'change more'], { ...session, MOCK_ACTIONS: 'append:other.txt:y;answer:SUMMARY: ok' }));
  assert.equal(s.run(['apply', applied]).status, 0);
  s.run(['run', '-i', 'someone else'], { CLAUDE_CODE_SESSION_ID: OTHER, MOCK_ACTIONS: 'append:app.txt:z;answer:SUMMARY: ok' });
  s.run(['run', 'a question'], session);

  const said = stop(s, {});
  assert.match(said, new RegExp(`isolated change of run ${left} \\(1 file\\) is neither applied nor discarded`));
  assert.match(said, new RegExp(`pitroom review ${left}`));
  assert.doesNotMatch(said, new RegExp(applied), 'an applied change is done');
  assert.equal(said.match(/isolated change of run/g).length, 1, 'not the other session\'s, not a read run');
  assert.equal(stop(s, {}), '', 'said once');
  assert.equal(stop(s, { session_id: OTHER, stop_hook_active: true }), '', 'never again in a turn a stop hook continued');
});

test('hook-stop: a follow-up carries the chain\'s patch, so only its last run is mentioned', () => {
  const s = sandbox();
  const session = { CLAUDE_CODE_SESSION_ID: SESSION };
  const first = idOf(s.run(['run', '-i', 'step 1'], { ...session, MOCK_ACTIONS: 'append:app.txt:a;answer:SUMMARY: 1' }));
  const second = idOf(s.run(['run', '--continue', first, 'step 2'], { ...session, MOCK_ACTIONS: 'append:app.txt:b;answer:SUMMARY: 2' }));
  const said = stop(s, {});
  assert.match(said, new RegExp(`run ${second}`));
  assert.doesNotMatch(said, new RegExp(`run ${first}`));
});

test('hook-stop: a run still going is mentioned, unless the agent already waits for Pitroom in the background', async () => {
  const s = sandbox();
  const session = { CLAUDE_CODE_SESSION_ID: SESSION, MOCK_ACTIONS: 'sleep:30;answer:SUMMARY: late' };
  const id = idOf(s.run(['run', '--bg', 'slow'], session));
  for (let i = 0; i < 80 && !/running/.test(s.run(['status', id]).stdout); i++) await new Promise((r) => setTimeout(r, 250));
  try {
    const waiting = { background_tasks: [{ id: 'b1', type: 'shell', status: 'running', command: `pitroom wait ${id}` }] };
    assert.equal(stop(s, waiting), '', 'a background `pitroom wait` will hear of the end');
    const said = stop(s, {});
    assert.match(said, new RegExp(`A run is still going: ${id}\\.`));
    assert.match(said, new RegExp(`pitroom wait ${id}`));
    assert.equal(stop(s, {}), '', 'said once');
  } finally {
    s.run(['stop', id]);
  }
});

test('hook-stop: silent without a session, on bad input, and for runs started outside Claude Code', () => {
  const s = sandbox();
  const env = { CLAUDE_CODE_SESSION_ID: '' };
  s.run(['run', '-i', 'outside'], { ...env, MOCK_ACTIONS: 'append:app.txt:x;answer:SUMMARY: ok' });
  assert.equal(stop(s, {}), '');
  assert.equal(stop(s, { session_id: undefined }), '');
  const bad = s.run(['hook-stop'], {}, 'not json');
  assert.equal(bad.status, 0);
  assert.equal(bad.stdout, '');
});

test('the Claude Code plugin runs hook-stop on Stop', () => {
  const hooks = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'claude-hooks.json'), 'utf8')).hooks;
  assert.match(hooks.Stop[0].hooks[0].command, /pitroom\.mjs" hook-stop$/);
});
