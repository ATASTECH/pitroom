// Pitroom's skills over MCP (the `io.modelcontextprotocol/skills` extension, protocol 2026-07-28): `skills/list` and
// `skills/get` give each skill's frontmatter and a manifest of its files (URI, SHA-256, size), and `resources/read`
// serves the files under `skill://<name>/…`. A host checks every file it reads against the manifest, so the manifest is
// computed from exactly the bytes served.
//
// What is served is the skill as installed, with one paragraph put after the frontmatter of SKILL.md: how the `pitroom`
// commands the skill names map to this server's tools, for a host without a shell. The frontmatter is unchanged.
//
// Which skills (config `mcpSkills`): "auto", the default, serves only those not installed on this machine already, since
// a host would show a skill it has from its skill folders and from this server twice (Claude Code: `pitroom-research`
// and `pitroom:pitroom-research`). Installed means a folder of that name with a SKILL.md where agents look for skills
// (~/.claude/skills, ~/.agents/skills, the project's .claude/skills and .agents/skills: where `pitroom install` and
// `install-skills` put them), or Pitroom's Claude Code plugin. "on" serves every skill, "off" none.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { effective } from '../core/config.js';
import { packageRoot, skillNames } from '../core/install.js';
import { type Json } from './mcp-support.js';
import { RpcError, TOOL_MAP } from './mcp-extras.js';

export const SKILLS_EXTENSION = 'io.modelcontextprotocol/skills';
const SCHEME = 'skill://';
/** The spec's limits per skill; a skill over them is not served. */
const MAX_FILES = 512;
const MAX_BYTES = 16 * 1024 * 1024;

interface Skill {
  name: string;
  frontmatter: Record<string, string>;
  /** Path inside the skill → the bytes served. */
  files: Map<string, Buffer>;
}

/** `key: value` lines, as Pitroom's skills write them; undefined for anything else (it is not served then). */
function parseFrontmatter(text: string): { fields: Record<string, string>; end: number } | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  if (!m) return undefined;
  const fields: Record<string, string> = {};
  for (const line of m[1]!.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (!kv) return undefined;
    let v = kv[2]!.trim();
    if (/^(["']).*\1$/.test(v)) v = v.slice(1, -1);
    fields[kv[1]!] = v;
  }
  return fields.name && fields.description ? { fields, end: m[0].length } : undefined;
}

function walk(dir: string, rel = ''): string[] {
  const out: string[] = [];
  for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (e.name.startsWith('.')) continue;
    const p = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) out.push(...walk(dir, p));
    else if (e.isFile()) out.push(p);
  }
  return out.sort();
}

function load(root: string, name: string): Skill | undefined {
  const dir = path.join(root, 'skills', name);
  const files = new Map<string, Buffer>();
  let total = 0;
  for (const rel of walk(dir)) {
    let bytes = fs.readFileSync(path.join(dir, rel));
    if (rel === 'SKILL.md') {
      const text = bytes.toString('utf8');
      const front = parseFrontmatter(text);
      if (!front || front.fields.name !== name) return undefined; // the spec: the folder's name is the skill's
      bytes = Buffer.from(`${text.slice(0, front.end)}\n> ${TOOL_MAP}\n${text.slice(front.end)}`, 'utf8');
    }
    files.set(rel, bytes);
    total += bytes.length;
  }
  if (!files.has('SKILL.md') || files.size > MAX_FILES || total > MAX_BYTES) return undefined;
  const front = parseFrontmatter(files.get('SKILL.md')!.toString('utf8'))!;
  return { name, frontmatter: front.fields, files };
}

/** Whether Pitroom's Claude Code plugin is installed (its skills come with it). */
function pluginInstalled(home: string): boolean {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(home, '.claude', 'plugins', 'installed_plugins.json'), 'utf8')) as { plugins?: Record<string, unknown> };
    return Object.keys(d.plugins ?? {}).some((k) => k.startsWith('pitroom@'));
  } catch {
    return false;
  }
}

/** The skills a host on this machine already has, from its skill folders or the plugin. */
function installed(names: string[]): Set<string> {
  const home = os.homedir();
  if (pluginInstalled(home)) return new Set(names);
  const dirs = [path.join(home, '.claude', 'skills'), path.join(home, '.agents', 'skills'), path.join(process.cwd(), '.claude', 'skills'), path.join(process.cwd(), '.agents', 'skills')];
  return new Set(names.filter((n) => dirs.some((d) => fs.existsSync(path.join(d, n, 'SKILL.md')))));
}

let cache: Skill[] | undefined;
function skills(): Skill[] {
  if (cache) return cache;
  const root = packageRoot();
  cache = [];
  const mode = effective().mcpSkills.value;
  if (mode === 'off') return cache;
  const names = skillNames(root);
  const have = mode === 'auto' ? installed(names) : new Set<string>();
  for (const name of names) {
    if (have.has(name)) continue;
    try {
      const s = load(root, name);
      if (s) cache.push(s);
    } catch {
      // a skill that cannot be read is left out
    }
  }
  return cache;
}

const uriOf = (s: Skill, rel: string) => `${SCHEME}${s.name}/${rel}`;

function entry(s: Skill): Json {
  return {
    uri: uriOf(s, 'SKILL.md'),
    frontmatter: s.frontmatter,
    resources: [...s.files].map(([rel, bytes]) => ({ uri: uriOf(s, rel), digest: `sha256:${crypto.createHash('sha256').update(bytes).digest('hex')}`, size: bytes.length })),
  };
}

const CACHE = { ttlMs: 300_000, cacheScope: 'public' };

/** Whether this server serves any skill (it declares the extension only then). */
export const servesSkills = (): boolean => skills().length > 0;

export const isSkillUri = (uri: unknown): uri is string => typeof uri === 'string' && uri.startsWith(SCHEME);

export const listSkills = (): Json => ({ skills: skills().map(entry), ...CACHE });

/** One skill's entry by the URI of its SKILL.md; an unknown one is -32602, as the spec has it. */
export function getSkill(uri: unknown): Json {
  const s = skills().find((x) => uriOf(x, 'SKILL.md') === uri);
  if (!s) throw new RpcError(-32602, `unknown skill: ${String(uri)}`);
  return { skill: entry(s), ...CACHE };
}

const MIME: Record<string, string> = { '.md': 'text/markdown', '.ts': 'text/x-typescript', '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json' };

/** A file of a skill, exactly the bytes its manifest describes. */
export function readSkillFile(uri: string): Json {
  const rest = uri.slice(SCHEME.length);
  const slash = rest.indexOf('/');
  const s = slash > 0 ? skills().find((x) => x.name === rest.slice(0, slash)) : undefined;
  const bytes = s?.files.get(rest.slice(slash + 1));
  if (!bytes) throw new RpcError(-32602, `unknown skill file: ${uri}`);
  return { contents: [{ uri, mimeType: MIME[path.extname(uri)] ?? 'text/plain', text: bytes.toString('utf8') }], ...CACHE };
}
