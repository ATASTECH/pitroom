// Pitroom's skills over MCP (the Skills extension of protocol 2026-07-28): listed with a manifest of every file, read
// as skill:// resources whose bytes match the manifest; by default only the skills not installed on the machine.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { sandbox } from './helpers.mjs';
import { connect } from './mcp-client.mjs';

const SKILLS = 'io.modelcontextprotocol/skills';
const ROOT = path.resolve(import.meta.dirname, '..');
const ALL = fs.readdirSync(path.join(ROOT, 'skills')).filter((d) => fs.existsSync(path.join(ROOT, 'skills', d, 'SKILL.md'))).sort();

/** A server whose home folder is empty (or holds what `setup` puts there). */
function server(env = {}, setup = () => {}) {
  const s = sandbox();
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'pitroom-home-'));
  setup(home);
  return connect(s, { HOME: home, USERPROFILE: home, ...env });
}

const result = (m) => {
  assert.ok(m.result, JSON.stringify(m.error));
  return m.result;
};

test('mcp skills: listed with their frontmatter and a manifest that matches the bytes served', async () => {
  const c = server();
  try {
    const caps = result(await c.call('server/discover')).capabilities;
    assert.deepEqual(caps.extensions[SKILLS], {});
    assert.deepEqual(caps.resources, {}, 'the extension needs the resources capability');

    const list = result(await c.call('skills/list'));
    assert.equal(list.resultType, 'complete');
    assert.equal(list.cacheScope, 'public');
    assert.ok(list.ttlMs > 0);
    assert.deepEqual(list.skills.map((s) => s.frontmatter.name).sort(), ALL);

    for (const entry of list.skills) {
      const name = entry.frontmatter.name;
      assert.equal(entry.uri, `skill://${name}/SKILL.md`);
      assert.ok(entry.frontmatter.description.length > 20, name);
      const files = fs.readdirSync(path.join(ROOT, 'skills', name), { recursive: true }).filter((f) => fs.statSync(path.join(ROOT, 'skills', name, f)).isFile());
      assert.deepEqual(entry.resources.map((r) => r.uri.slice(`skill://${name}/`.length)).sort(), files.map((f) => f.split(path.sep).join('/')).sort(), `${name}: every file in the manifest`);
      for (const r of entry.resources) {
        const read = result(await c.call('resources/read', { uri: r.uri }));
        const bytes = Buffer.from(read.contents[0].text, 'utf8');
        assert.equal(bytes.length, r.size, r.uri);
        assert.equal(`sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`, r.digest, r.uri);
        if (r.uri.endsWith('/SKILL.md')) {
          assert.equal(read.contents[0].mimeType, 'text/markdown');
          const text = read.contents[0].text;
          const front = /^---\n([\s\S]*?)\n---\n/.exec(text)[1];
          assert.match(front, new RegExp(`^name: ${name}$`, 'm'), 'frontmatter unchanged');
          assert.match(text.slice(text.indexOf('\n---\n') + 5), /^\n> Through this MCP server the `pitroom` commands below are tools/, 'the tool map follows the frontmatter');
        }
      }
    }

    const one = result(await c.call('skills/get', { uri: 'skill://pitroom-research/SKILL.md' }));
    assert.equal(one.skill.frontmatter.name, 'pitroom-research');
    assert.deepEqual(one.skill, list.skills.find((s) => s.frontmatter.name === 'pitroom-research'));
    for (const [method, params] of [['skills/get', { uri: 'skill://nope/SKILL.md' }], ['resources/read', { uri: 'skill://pitroom-research/nope.md' }], ['resources/read', { uri: 'skill://pitroom-research/../../package.json' }]]) {
      const m = await c.call(method, params);
      assert.equal(m.error?.code, -32602, `${method} ${params.uri}`);
    }
  } finally {
    await c.close();
  }
});

test('mcp skills: "auto" leaves out what is installed (skill folders, the Claude Code plugin); "on" and "off" force it', async () => {
  const names = async (c) => result(await c.call('skills/list')).skills.map((s) => s.frontmatter.name).sort();
  const declared = async (c) => SKILLS in (result(await c.call('server/discover')).capabilities.extensions ?? {});
  const linked = (home) => {
    for (const [dir, name] of [['.claude', 'pitroom-research'], ['.agents', 'pitroom-review']]) {
      fs.mkdirSync(path.join(home, dir, 'skills', name), { recursive: true });
      fs.writeFileSync(path.join(home, dir, 'skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: x\n---\n`);
    }
  };
  const plugin = (home) => {
    fs.mkdirSync(path.join(home, '.claude', 'plugins'), { recursive: true });
    fs.writeFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'pitroom@pitroom': [{ scope: 'user' }] } }));
  };
  const cases = [
    [{}, linked, ALL.filter((n) => n !== 'pitroom-research' && n !== 'pitroom-review')],
    [{}, plugin, []],
    [{ PITROOM_MCP_SKILLS: 'on' }, plugin, ALL],
    [{ PITROOM_MCP_SKILLS: 'off' }, () => {}, []],
  ];
  for (const [env, setup, want] of cases) {
    const c = server(env, setup);
    try {
      assert.deepEqual(await names(c), want, `${JSON.stringify(env)} ${setup.name}`);
      assert.equal(await declared(c), want.length > 0, 'the extension is declared only with skills to serve');
    } finally {
      await c.close();
    }
  }
});
