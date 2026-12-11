// pitroom_apply on a patch that deletes files asks the user, not the agent, where the client can ask (MCP elicitation
// in the multi round-trip form of protocol 2026-07-28): only an explicit yes applies the deletions.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { posixOnly, sandbox } from './helpers.mjs';
import { connect } from './mcp-client.mjs';

const KEY = 'confirmDelete';
const idOf = (r) => /run (\d{8}-\d{6}-[0-9a-f]{4})/.exec(r.stdout)[1];

/** A sandbox with a finished isolated run that deletes other.txt and appends to app.txt. */
function withDeletion() {
  const s = sandbox();
  const id = idOf(s.run(['run', '-i', 'remove a file'], { MOCK_ACTIONS: 'exec:rm other.txt;append:app.txt:kept;answer:SUMMARY: removed a file' }));
  return { s, id, gone: path.join(s.repo, 'other.txt'), app: path.join(s.repo, 'app.txt') };
}

/** pitroom_apply as a client that can ask its user; `answer` is what the user said, with the state the client got back. */
const apply = (c, args, answer) =>
  c.call('tools/call', { name: 'pitroom_apply', arguments: args, ...(answer ?? {}) }, false, true).then((m) => m.result);

test('mcp apply: a deleting patch asks the user; a yes applies it with the deletions', { skip: posixOnly }, async () => {
  const { s, id, gone, app } = withDeletion();
  const c = connect(s);
  try {
    const asked = await apply(c, { run: id });
    assert.equal(asked.resultType, 'input_required');
    const q = asked.inputRequests[KEY];
    assert.equal(q.method, 'elicitation/create');
    assert.equal(q.params.mode, 'form');
    assert.match(q.params.message, new RegExp(`^Apply run ${id}\\? It deletes 1 file:\n  other\\.txt\n`));
    assert.ok(q.params.message.split('\n')[0].length <= 60, 'a first line a terminal shows whole');
    assert.deepEqual(q.params.requestedSchema, { type: 'object', properties: {} }, 'no fields: Accept is the yes');
    assert.ok(fs.existsSync(gone), 'nothing happens while the user is asked');

    const yes = await apply(c, { run: id }, { inputResponses: { [KEY]: { action: 'accept', content: {} } }, requestState: asked.requestState });
    assert.equal(yes.resultType, 'complete');
    assert.equal(yes.isError, false, yes.content[0].text);
    assert.match(yes.content[0].text, /The user allowed the deletions/);
    assert.ok(!fs.existsSync(gone), 'deleted after the yes');
    assert.match(fs.readFileSync(app, 'utf8'), /kept/);
  } finally {
    await c.close();
  }
});

test('mcp apply: a no, a dismissed question or a stale answer applies nothing', { skip: posixOnly }, async () => {
  const { s, id, gone, app } = withDeletion();
  const c = connect(s);
  try {
    const { requestState } = await apply(c, { run: id });
    const answers = [
      [{ action: 'decline' }, /declined/],
      [{ action: 'cancel' }, /dismissed/],
    ];
    for (const [answer, why] of answers) {
      const r = await apply(c, { run: id }, { inputResponses: { [KEY]: answer }, requestState });
      assert.equal(r.isError, true);
      assert.match(r.content[0].text, why);
      assert.match(r.content[0].text, /Nothing was applied/);
    }
    const stale = await apply(c, { run: id }, { inputResponses: { [KEY]: { action: 'accept' } }, requestState: 'apply-delete:0000' });
    assert.equal(stale.resultType, 'input_required', 'an answer to another question is not taken: asked again');
    assert.ok(fs.existsSync(gone));
    assert.doesNotMatch(fs.readFileSync(app, 'utf8'), /kept/);
  } finally {
    await c.close();
  }
});

test('mcp apply: a client that cannot ask, or allowDelete, keeps the old behaviour; a patch without deletions is not asked about', { skip: posixOnly }, async () => {
  const { s, id, gone } = withDeletion();
  const c = connect(s);
  try {
    const cannot = (await c.call('tools/call', { name: 'pitroom_apply', arguments: { run: id } }, false, false)).result;
    assert.equal(cannot.resultType, 'complete');
    assert.equal(cannot.isError, true);
    assert.match(cannot.content[0].text, /deletes 1 file.*--allow-delete/s, 'refused as before');
    assert.ok(fs.existsSync(gone));

    const plain = idOf(s.run(['run', '-i', 'only add'], { MOCK_ACTIONS: 'append:notes.txt:more;answer:SUMMARY: ok' }));
    const added = await apply(c, { run: plain });
    assert.equal(added.resultType, 'complete', 'nothing to ask about');
    assert.equal(added.isError, false, added.content[0].text);

    const allowed = await apply(c, { run: id, allowDelete: true });
    assert.equal(allowed.resultType, 'complete', 'the agent passed allowDelete itself, as before');
    assert.equal(allowed.isError, false, allowed.content[0].text);
    assert.ok(!fs.existsSync(gone));
  } finally {
    await c.close();
  }
});
