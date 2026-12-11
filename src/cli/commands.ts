// One function per `pitroom` command. Each returns the process exit code.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { configPath, effective, loadConfig } from '../core/config.js';
import { formatInit, planInit, writeInit } from '../core/init.js';
import { DeletionRefused, UserError } from '../core/errors.js';
import { groupIds, headline, table, waitMany, watch } from '../core/group.js';
import { install, uninstall } from '../core/install.js';
import { installMcp, parseClients, uninstallMcp } from '../core/mcp-install.js';
import { badgeUrl, card, compact, primaryPrice, readLedger, settleLedger, totals, usd, workerPrice } from '../core/receipt.js';
import { catalogLabel, catalogStatus, refreshCatalog } from '../core/prices.js';
import { getBackend } from '../backends/index.js';
import type { Target } from '../backends/types.js';
import { resolveChain } from '../core/chain.js';
import { parseTarget } from '../core/target.js';
import { addNote, formatPlanStatus, planStatus } from '../core/plan-status.js';
import { formatReport, progress, readSummary } from '../core/report.js';
import { auditTask, auditors } from '../core/audit.js';
import { cacheKey, cachedNote, findCached } from '../core/cache.js';
import { expandScopes, scopedTask } from '../core/scopes.js';
import { type EvalRow, formatEval, loadEval, scoreAnswer, summarize, truthOf } from '../core/eval.js';
import { repoRoot } from '../vcs/git.js';
import { prune as pruneSnapshots } from '../core/snapshot.js';
import { activeCooldowns, clearCooldowns, untilText } from '../core/cooldown.js';
import { TEMPLATE, pickReviewer, rangeReview, runReview, writePackage } from '../core/review.js';
import { fill, loadTemplate } from '../core/templates.js';
import { formatModels, modelTable } from '../core/models.js';
import { dashCommand } from '../core/dash.js';
import { archivedRun, historyFile, historyStats, importRuns, listHistory, openDb, readRunFile, recordRun } from '../core/history.js';
import { stopReminder } from '../core/stop-hook.js';
import { hookCards, statusLine } from '../core/ui.js';
import { type RunOptions, applyRun, discardRun, execute, prepareRun, revertRun, startInBackground, stopRun } from '../core/run.js';
import { MAX_RACE, formatRace, settleRace, startRace } from '../core/race.js';
import { MAX_MAP_TOKENS, MIN_MAP_TOKENS, buildMap } from '../core/repomap.js';
import {
  type RunMeta, TERMINAL, freshMeta, isActive, listRunIds, readMeta, resolveRun, runDir, runFile, writeMeta,
} from '../core/store.js';
import { type Parsed, exitCodeFor, flag, has, parseDuration, planStep, readTask, runOptions } from './args.js';
import { dim, stateColour } from '../core/style.js';

/** Runs a prepared run in the foreground, or starts it in the background with --bg. */
async function launch(p: Parsed, meta: RunMeta): Promise<number> {
  if (has(p, 'bg')) {
    startInBackground(meta);
    console.log(
      has(p, 'json')
        ? JSON.stringify(meta, null, 2)
        : `pitroom started ${meta.mode} run ${meta.id} in background${meta.group ? ` (group ${meta.group})` : ''}\n` +
            `   wait:   pitroom wait ${meta.id}\n   status: pitroom status ${meta.id}` +
            meta.warnings.map((w) => `\nwarning: ${w}`).join(''),
    );
    return 0;
  }
  const done = await execute(meta);
  console.log(has(p, 'json') ? JSON.stringify(done, null, 2) : formatReport(done));
  return exitCodeFor(done);
}

export async function cmdRun(p: Parsed): Promise<number> {
  const opts = { ...runOptions(p, readTask(p)), plan: planStep(p) };
  if (!opts.task.trim() && !opts.plan) throw new UserError('no task given (pitroom "find where X is handled")');
  const race = flag(p, 'race');
  if (race !== undefined) return runRace(p, opts, raceSize(race));
  const cache = cacheKey(opts);
  // --fresh asks a worker, and its answer is the one found from then on
  const hit = cache && !has(p, 'fresh') ? findCached(cache) : undefined;
  if (hit) {
    // the same question on the same code: the earlier answer, and no worker runs
    console.log(has(p, 'json') ? JSON.stringify({ ...hit, cached: true }, null, 2) : `${cachedNote(hit)}\n\n${formatReport(hit)}`);
    return exitCodeFor(hit);
  }
  return launch(p, prepareRun({ ...opts, cache }));
}

/**
 * `pitroom map [--task TEXT] [--tokens N] [--fresh]`: the map a run's prompt gets with --map, for a look at what a
 * worker is told for that task (or for your agent). --fresh reads every file's names again.
 */
export function cmdMap(p: Parsed): number {
  const dir = path.resolve(flag(p, 'dir') ?? process.cwd());
  if (!repoRoot(dir)) throw new UserError(`not in a git repository: ${dir} (the map lists the files git sees)`, 3);
  const raw = flag(p, 'tokens');
  if (raw !== undefined && !(/^\d+$/.test(raw) && Number(raw) >= MIN_MAP_TOKENS && Number(raw) <= MAX_MAP_TOKENS)) {
    throw new UserError(`--tokens takes the map's budget, ${MIN_MAP_TOKENS} to ${MAX_MAP_TOKENS}, not "${raw}"`);
  }
  const tokens = raw === undefined ? effective().repoMapTokens.value : Number(raw);
  const { text, stats } = buildMap(dir, { task: flag(p, 'task') ?? p.positional.join(' '), tokens, fresh: has(p, 'fresh') });
  console.log(text || '(git lists no files here)');
  console.error(dim(
    `── ${text.length} characters, ~${Math.ceil(text.length / 4)} of ${tokens} tokens · ${stats.files} files in ${stats.folders} folders · ` +
      `names read from ${stats.read} file${stats.read === 1 ? '' : 's'}, ${stats.known} already known`,
  ));
  return 0;
}

function raceSize(v: string): number {
  if (!/^\d+$/.test(v) || Number(v) < 2 || Number(v) > MAX_RACE) throw new UserError(`--race takes how many workers race, 2 to ${MAX_RACE}, not "${v}"`);
  return Number(v);
}

/** `pitroom run -i --race N`: N workers make the same change; in the foreground, waits for all and names the winner. */
async function runRace(p: Parsed, opts: RunOptions, size: number): Promise<number> {
  const metas = startRace(opts, size);
  const group = metas[0]!.group!;
  const ids = metas.map((m) => m.id);
  const started = [`pitroom race "${group}": ${size} workers make the same change, each in an isolated copy`, ...metas.map((m) => `   ${m.id}  ${describeRacer(m)}`)];
  if (has(p, 'bg')) {
    console.log(has(p, 'json') ? JSON.stringify({ group, runs: ids }, null, 2) : [...started, `   live:    pitroom watch -g ${group}`, `   results: pitroom wait -g ${group}   (names the winner)`].join('\n'));
    return 0;
  }
  if (!has(p, 'json')) console.error(`${started.join('\n')}\n   waiting for all of them (follow: pitroom watch -g ${group}; stop: pitroom stop -g ${group})`);
  await waitMany(ids, { any: false, timeoutMs: 7 * 86_400_000 });
  return printRace(p, ids);
}

const describeRacer = (m: RunMeta) => (m.worker.model ? `${m.worker.backend}:${m.worker.model}` : m.worker.backend);

/** The race's places and the winner's report; exit as the winner's run, or 1 when there is none. */
function printRace(p: Parsed, ids: string[]): number {
  const placings = settleRace(ids)!;
  const winner = placings[0]!.meta;
  const won = winner.state === 'done' && !!winner.changes?.length;
  if (has(p, 'json')) {
    console.log(JSON.stringify({ winner: won ? winner.id : undefined, places: placings.map((x) => ({ place: x.place, id: x.meta.id, why: x.why })) }, null, 2));
  } else {
    console.log(`${formatRace(placings)}${won ? `\n\n${formatReport(winner)}` : ''}`);
  }
  return won ? exitCodeFor(winner) : 1;
}

/** A read-only review of a run's change, of a fix round, or of a commit range. */
export async function cmdReview(p: Parsed): Promise<number> {
  const range = flag(p, 'range');
  if (range && p.positional.length) throw new UserError('review takes a run or --range A..B, not both');
  if (flag(p, 'plan') && !range) throw new UserError("--plan goes with --range (a run's review already knows its plan)");
  if (has(p, 'write') || has(p, 'isolate')) throw new UserError('reviews are read-only; drop -w/-i');
  if (has(p, 'continue')) throw new UserError('to review a follow-up, pass its run id: pitroom review <run>');
  const job = range ? rangeReview(range, flag(p, 'dir') ?? process.cwd(), flag(p, 'plan')) : runReview(resolveRun(p.positional[0]));
  const packageFile = writePackage(job);
  let meta: RunMeta;
  try {
    meta = prepareRun({
      ...runOptions(p, fill(loadTemplate(TEMPLATE[job.kind]), { PACKAGE_FILE: packageFile })),
      mode: 'read',
      dir: job.dir,
      worker: flag(p, 'worker') ?? (flag(p, 'tier') ? undefined : pickReviewer(job)),
      group: flag(p, 'group') ?? job.group,
      review: { of: job.of, kind: job.kind, packageFile, plan: job.plan },
    });
    // The reviewer defaults to another backend than the implementer; when none
    // differs it falls back to the default worker, possibly the same model
    // grading itself. Say so on the report, but only for automatic picks: an
    // explicitly named reviewer (-W/--tier) and range reviews need no warning.
    // A configured `review` tier is the user's own choice, so it needs no warning.
    const automatic = !range && !flag(p, 'worker') && !flag(p, 'tier') && !effective().tiers.value.review;
    if (automatic && job.implementer && meta.worker.backend === job.implementer.backend) {
      meta.warnings.push(
        `reviewer runs on the same backend as the implementer (${job.implementer.backend}); configure tiers "standard" or "capable" for a second model`,
      );
      writeMeta(meta);
    }
  } catch (e) {
    fs.rmSync(packageFile, { force: true });
    throw e;
  }
  fs.writeFileSync(runFile(meta.id, 'package.md'), job.package);
  return launch(p, meta);
}

/** Another worker re-checks a finished read run's answer: AGREE, PARTIAL or DISAGREE with the claims it disputes. */
export async function cmdAudit(p: Parsed): Promise<number> {
  if (!p.positional[0]) throw new UserError('pitroom audit RUN: which run?');
  if (has(p, 'write') || has(p, 'isolate')) throw new UserError('audits are read-only; drop -w/-i');
  const m = freshMeta(resolveRun(p.positional[0]));
  if (isActive(m.state)) throw new UserError(`run ${m.id} is still ${m.state}; pitroom wait ${m.id} first`, 3);
  if (m.reviewOf || m.auditOf) throw new UserError(`run ${m.id} is itself a ${m.reviewOf ? 'review' : 'audit'}`);
  if (m.mode !== 'read') throw new UserError(`run ${m.id} changed files; an audit re-checks a read run's answer: pitroom review ${m.id} judges a change`);
  const answer = readSummary(m);
  if (!answer.trim()) throw new UserError(`run ${m.id} gave no answer to audit`);
  // a worker or tier you name has no fallback; else the first auditor, with the others as its fallbacks
  const named = flag(p, 'worker') ?? flag(p, 'tier');
  const [worker, ...others]: (string | undefined)[] = named ? [flag(p, 'worker')] : auditors(m);
  if (!worker && !flag(p, 'tier')) {
    throw new UserError('no other worker to audit with: name one with -W, or configure tiers "audit" or "cheap", or fallback workers, that differ from the one that answered', 3);
  }
  const a = prepareRun({
    ...runOptions(p, auditTask(m, answer)),
    mode: 'read',
    dir: m.dir,
    worker,
    group: flag(p, 'group') ?? m.group,
    noFallback: !!named,
    fallbackTo: others as string[],
    audit: { of: m.id },
    auditRate: undefined,
  });
  m.audit = { id: a.id, state: 'running' };
  writeMeta(m);
  return launch(p, a);
}

/** `pitroom prices`: the price catalog (see core/prices.ts), what it holds and which prices the workers in use get. */
export async function cmdPrices(p: Parsed): Promise<number> {
  if (has(p, 'refresh')) {
    const r = await refreshCatalog();
    if (r.state === 'failed') {
      if (!has(p, 'quiet')) console.error(`could not refresh the price catalog: ${r.error}`);
      return 1;
    }
    if (!has(p, 'quiet')) console.log(`price catalog updated: ${r.models} priced models`);
  }
  const st = catalogStatus();
  const priced = (t: Target) => {
    const backend = getBackend(t.backend);
    const model = (t.model ?? '').split('#')[0];
    const price = workerPrice(t.backend, model);
    return {
      worker: model ? `${t.backend}:${model}` : t.backend,
      reportsCost: backend.capabilities.reportsCost,
      price: price ? { name: price.name, source: price.source, input: price.input, output: price.output, cachedInput: price.cachedInput } : undefined,
    };
  };
  // the workers named, else the ones in use (the worker and its fallbacks)
  const asked = p.positional.length > 0;
  const used = asked
    ? p.positional.map((spec) => priced(parseTarget(spec, resolveChain().worker.backend)))
    : (() => {
        try {
          const chain = resolveChain();
          return [chain.worker, ...chain.fallback].map(priced);
        } catch {
          return [];
        }
      })();
  const primary = primaryPrice();
  if (has(p, 'json')) return console.log(JSON.stringify({ ...st, primary, workers: used }, null, 2)), 0;
  console.log(`price feed: ${st.enabled ? 'on' : 'off ("priceFeed": true in the config turns it on: Pitroom then fetches one public file, see PRIVACY.md)'}`);
  console.log(`source:     ${st.url}${st.enabled ? `, refreshed after a run when older than ${st.hours} h` : ''}`);
  console.log(st.models ? `catalog:    ${st.models} priced models, updated ${st.ageHours! < 1 ? 'within the hour' : `${st.ageHours!.toFixed(1)} h ago`}` : 'catalog:    none yet (pitroom prices --refresh fetches it)');
  if (st.lastFailure) console.log(`last try:   failed: ${st.lastFailure.replace(/^\S+ /, '')}`);
  console.log(`primary:    ${primary.name}: in ${primary.input} · out ${primary.output} · cached ${primary.cachedInput} USD/1M  (what the savings are measured against)`);
  if (used.length) {
    console.log(asked ? '\nthe workers asked about:' : '\nthe workers in use:');
    for (const u of used) {
      const what = u.reportsCost ? 'reports its own cost' : u.price ? `in ${u.price.input} · out ${u.price.output} · cached ${u.price.cachedInput} USD/1M  (${u.price.source === 'catalog' ? `price catalog ${catalogLabel()}` : 'your workerPrices'})` : 'no price: its runs count as free in the savings';
      console.log(`  ${u.worker.padEnd(Math.max(36, ...used.map((x) => x.worker.length)))} ${what}`);
    }
  }
  return 0;
}

/** The models that said "rate limited" and are being left alone for now; --clear tries them again. */
export function cmdCooldown(p: Parsed): number {
  if (has(p, 'clear')) {
    const n = clearCooldowns();
    console.log(n ? `cleared ${n} cooldown${n === 1 ? '' : 's'}: those models are tried again` : 'no cooldowns');
    return 0;
  }
  const all = activeCooldowns();
  if (has(p, 'json')) {
    console.log(JSON.stringify(all, null, 2));
    return 0;
  }
  const rows = Object.values(all);
  if (!rows.length) {
    console.log('no model is cooling down');
    return 0;
  }
  console.log('Models left alone for now (runs go to the next worker; they are tried again after the time shown):');
  for (const c of rows) console.log(`  ${c.target.padEnd(52)} ${untilText(c)} · ${c.reason.slice(0, 90)}`);
  console.log('\npitroom cooldown --clear   try them again now');
  return 0;
}

/** `pitroom plan status PLAN` / `pitroom plan note PLAN "Task N: …"`. */
export function cmdPlan(p: Parsed): number {
  const [sub, file, ...rest] = p.positional;
  if (sub === 'status' && file) {
    const s = planStatus(file);
    console.log(
      has(p, 'json')
        ? JSON.stringify({ plan: s.plan.file, title: s.plan.title, tasks: s.tasks, rulings: s.rulings, notesFile: s.notesFile }, null, 2)
        : formatPlanStatus(s),
    );
    return 0;
  }
  if (sub === 'note' && file && rest.length) {
    console.log(`noted in ${addNote(file, rest.join(' '))}`);
    return 0;
  }
  throw new UserError('usage: pitroom plan status PLAN.md [--json] | pitroom plan note PLAN.md "Task N: …"');
}

/** Several tasks as one group of background workers. */
export function cmdCrew(p: Parsed): number {
  const file = flag(p, 'task-file');
  let tasks = (file ? fs.readFileSync(file, 'utf8').split(/^\s*---\s*$/m) : p.positional).map((t) => t.trim()).filter(Boolean);
  if (!tasks.length) throw new UserError('crew needs tasks: pitroom crew -g NAME "task 1" "task 2" (or --task-file with --- separators)');
  const over = p.flags.get('over');
  if (over) {
    if (tasks.length > 1) throw new UserError('--over takes one task, run once per part: pitroom crew --over src/a,src/b "Find … in {scope}"');
    const mode = has(p, 'isolate') ? 'isolate' : has(p, 'write') ? 'write' : 'read';
    tasks = expandScopes(over, flag(p, 'dir') ?? process.cwd()).map((scope) => scopedTask(tasks[0]!, scope, mode));
  }
  if (has(p, 'write') && tasks.length > 1) {
    throw new UserError('parallel --write runs would edit the same tree; use --isolate (each worker gets its own isolated copy)');
  }
  if (has(p, 'continue')) throw new UserError('--continue applies to a single run; use pitroom run --continue');
  if (has(p, 'plan') || has(p, 'step')) {
    throw new UserError("start plan tasks with pitroom run -i --plan PLAN --step N --bg (they share the plan's group)");
  }
  const group = flag(p, 'group') ?? `crew-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}`;
  const metas = tasks.map((task) => startInBackground(prepareRun({ ...runOptions(p, task), group })));
  if (has(p, 'json')) {
    console.log(JSON.stringify({ group, runs: metas.map((m) => ({ id: m.id, mode: m.mode, task: m.task })) }, null, 2));
    return 0;
  }
  console.log(`pitroom crew "${group}": ${metas.length} ${metas[0]!.mode} workers started (max ${effective().maxParallel.value} at once)`);
  for (const m of metas) console.log(`   ${m.id}  ${m.task.replace(/\s+/g, ' ').slice(0, 70)}`);
  console.log(`   live:    pitroom watch -g ${group}        (agents: add --json)\n   results: pitroom wait -g ${group}`);
  return 0;
}

/**
 * `pitroom eval QUESTIONS.json [-W worker]…`: every question to every worker (by default the configured one), as read
 * runs of one group, then scored against the known answers. Each worker answers for itself: no fallback, no audit,
 * no cached answer.
 */
export async function cmdEval(p: Parsed): Promise<number> {
  const file = p.positional[0];
  if (!file || p.positional.length > 1) throw new UserError('eval takes one questions file: pitroom eval QUESTIONS.json [-W worker]… (see pitroom --help)');
  if (has(p, 'write') || has(p, 'isolate') || has(p, 'continue') || has(p, 'plan')) throw new UserError('eval asks read questions: drop -w/-i/--continue/--plan');
  const questions = loadEval(file);
  const base = runOptions(p, 'eval');
  const root = repoRoot(path.resolve(base.dir));
  // looked up before any worker starts: a truth that cannot be found stops the eval, not a score of 0
  const truths = new Map(questions.map((q) => [q.id, truthOf(q, root)]));
  const workers = [...new Set(p.flags.get('worker') ?? [effective().worker.value])];
  const group = flag(p, 'group') ?? `eval-${new Date().toISOString().slice(11, 19).replace(/:/g, '')}`;
  const started = workers.flatMap((worker) =>
    questions.map((q) => ({ q, worker, meta: startInBackground(prepareRun({ ...runOptions(p, q.task), worker, auditRate: 0, noFallback: true, group })) })),
  );
  if (!has(p, 'json')) console.error(`pitroom eval "${group}": ${questions.length} questions × ${workers.length} worker${workers.length === 1 ? '' : 's'} started (pitroom watch -g ${group})`);
  // every run has its own timeout; this only guards against a run whose process vanished
  const rounds = Math.ceil(started.length / effective().maxParallel.value);
  const { metas } = await waitMany(started.map((s) => s.meta.id), { any: false, timeoutMs: (base.timeoutSec * rounds + 120) * 1000 });
  const rows: EvalRow[] = started.map((s, i) => {
    const m = metas[i]!;
    const answer = readRunFile(m.id, 'summary.md') ?? '';
    const res = m.state === 'done' ? scoreAnswer(s.q, truths.get(s.q.id)!, answer, root) : { score: 0, got: `(${m.state})` };
    const seconds = m.endedAt ? Math.round((Date.parse(m.endedAt) - Date.parse(m.startedAt)) / 1000) : undefined;
    return { question: s.q.id, kind: s.q.kind, worker: s.worker, run: m.id, state: m.state, score: res.score, got: res.got, seconds, tokens: m.usage?.total };
  });
  console.log(has(p, 'json') ? JSON.stringify({ group, truths: Object.fromEntries(truths), summary: summarize(rows), rows }, null, 2) : formatEval(rows, group));
  return 0;
}

/** Runs named on the command line, or a group's, or a default. */
function selectIds(p: Parsed, fallback: () => string[]): string[] {
  const group = flag(p, 'group');
  if (group) {
    const ids = groupIds(group);
    if (!ids.length) throw new UserError(`no runs in group "${group}"`);
    return ids;
  }
  return p.positional.length ? p.positional.map((r) => resolveRun(r)) : fallback();
}

export function cmdStatus(p: Parsed): number {
  if (flag(p, 'group') || p.positional.length > 1) {
    const metas = selectIds(p, () => []).map((id) => freshMeta(id));
    console.log(table(metas));
    return metas.some((m) => isActive(m.state)) ? 75 : 0;
  }
  const meta = freshMeta(resolveRun(p.positional[0]));
  console.log(isActive(meta.state) ? progress(meta) : formatReport(meta));
  return exitCodeFor(meta);
}

export async function cmdWait(p: Parsed): Promise<number> {
  const ids = selectIds(p, () => [resolveRun(undefined)]);
  const { metas, timedOut } = await waitMany(ids, {
    any: has(p, 'any'),
    timeoutMs: parseDuration(flag(p, 'timeout') ?? '540') * 1000,
  });
  const finished = metas.filter((m) => TERMINAL.includes(m.state));
  const pending = metas.filter((m) => isActive(m.state));
  // a race's group, ended: its places and the winner's report, not every racer's
  if (flag(p, 'group') && !pending.length && metas.every((m) => m.race)) return printRace(p, ids);
  const parts = finished.map((m) =>
    has(p, 'brief') ? `pitroom ${m.state} · ${m.id} · ${headline(m) || m.error || m.task}` : formatReport(m),
  );
  for (const m of pending) parts.push(progress(m));
  if (pending.length) {
    const again = flag(p, 'group') ? `-g ${flag(p, 'group')}` : pending.map((m) => m.id).join(' ');
    parts.push(`── ${pending.length} still active: pitroom wait ${again}`);
  }
  console.log(parts.join(metas.length > 1 && !has(p, 'brief') ? '\n\n════════\n\n' : '\n'));
  if (pending.length && (timedOut || !has(p, 'any'))) return 75;
  return finished.map(exitCodeFor).find((c) => c !== 0) ?? 0;
}

export async function cmdWatch(p: Parsed): Promise<number> {
  const group = flag(p, 'group');
  const explicit = p.positional.map((r) => resolveRun(r));
  const initial = group ? groupIds(group) : explicit.length ? explicit : listRunIds().filter((id) => isActive(freshMeta(id).state));
  if (!initial.length) {
    console.log(group ? `no runs in group "${group}"` : 'nothing is running');
    return 0;
  }
  const brief = has(p, 'brief');
  const { metas, timedOut } = await watch(group ? () => groupIds(group) : () => initial, {
    json: !brief && (has(p, 'json') || !process.stdout.isTTY),
    brief,
    intervalMs: parseDuration(flag(p, 'interval') ?? '2') * 1000,
    timeoutMs: flag(p, 'timeout') ? parseDuration(flag(p, 'timeout')!) * 1000 : 0,
    write: (s) => process.stdout.write(s),
  });
  if (timedOut) return 75;
  return metas.some((m) => m.state !== 'done') ? 1 : 0;
}

/** A live page of the runs, for agent apps that show neither hooks nor a status line. */
export async function cmdDash(p: Parsed): Promise<number> {
  const port = flag(p, 'port');
  if (port !== undefined && !(/^\d+$/.test(port) && Number(port) <= 65535)) throw new UserError('--port takes a number from 0 to 65535 (0 picks a free one)');
  return dashCommand({
    port: port === undefined ? undefined : Number(port),
    idleMs: flag(p, 'idle') ? parseDuration(flag(p, 'idle')!) * 1000 : undefined,
    detach: has(p, 'detach'),
    stop: has(p, 'stop'),
    open: has(p, 'open'),
    serve: has(p, 'serve'),
    log: (s) => console.log(s),
  });
}

const when = (iso: string) => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const secs = (s: number | undefined | null) => (s == null ? '-' : s >= 3600 ? `${Math.floor(s / 3600)}h${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}m` : s >= 60 ? `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, '0')}s` : `${Math.round(s)}s`);

/** Finished runs from the SQLite history: search, filter, per-worker statistics, import. */
export function cmdHistory(p: Parsed): number {
  if (!openDb()) throw new UserError('the history needs Node.js 22.13+ (node:sqlite)', 3);
  const sub = p.positional[0];
  if (sub === 'import') {
    const r = importRuns();
    console.log(`imported ${r.imported} run(s); ${r.known} were already in the history (${historyFile()})`);
    return 0;
  }
  importRuns(); // cheap when up to date; takes in runs from before the history existed
  settleLedger(); // finished runs whose process died before their ledger line
  const since = sinceMs(flag(p, 'since'));
  if (sub === 'stats') {
    const s = historyStats(since);
    if (has(p, 'json')) return console.log(JSON.stringify(s, null, 2)), 0;
    const t = s.totals;
    const limited = t.limited ? ` · ${t.limited} rate-limited (${s.rateLimits === 'counted' ? 'counted as not ok' : 'left out; "countRateLimits": true counts them'})` : '';
    console.log(`${t.runs} runs · ${t.ok} ok · ${t.failed} not ok${limited} · ${secs(t.seconds)} of worker time · ${(t.tokens / 1e6).toFixed(1)}M tokens · ~${usd(t.saved)} saved`);
    const rows = s.byWorker.map((w) => [`${w.backend}${w.model ? `:${w.model}` : ''}`, String(w.runs), (w.runs ? `${Math.round((100 * w.ok) / w.runs)}%` : '-'), w.limited ? String(w.limited) : '-', secs(w.avgSeconds), w.avgTokens ? `${Math.round(w.avgTokens / 1000)}k` : '-', `~${usd(w.saved)}`]);
    const head = ['WORKER', 'RUNS', 'OK', 'LIMITED', 'AVG TIME', 'AVG TOKENS', 'SAVED'];
    const widths = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
    const fmt = (r: string[]) => r.map((c, i) => (i === 0 ? c.padEnd(widths[i]!) : c.padStart(widths[i]!))).join('  ');
    if (rows.length) console.log(`\n${[fmt(head), ...rows.map(fmt)].join('\n')}`);
    return 0;
  }
  const limit = flag(p, 'limit') ? Number(flag(p, 'limit')) : 20;
  const { rows, total } = listHistory({ text: p.positional.join(' '), model: flag(p, 'model'), state: flag(p, 'state'), group: flag(p, 'group'), sinceMs: since, limit });
  if (has(p, 'json')) return console.log(JSON.stringify({ total, rows }, null, 2)), 0;
  if (!rows.length) return console.log(total ? 'nothing on this page' : 'no matching runs'), 0;
  // an estimated cost (the CLI reported none) is marked, so it is never read as what the provider billed
  const cost = (r: (typeof rows)[number]) => (r.cost === undefined ? '-' : r.cost === 0 ? 'free' : `${r.costEstimated ? '~' : ''}${usd(r.cost)}`);
  const body = rows.map((r) => [r.id, when(r.startedAt), r.verifyFailed ? 'verify failed' : r.state, `${r.backend}${r.model ? ` (${r.model.split('/').pop()})` : ''}`, secs(r.seconds), cost(r), r.task.length > 60 ? `${r.task.slice(0, 59)}…` : r.task]);
  const head = ['RUN', 'WHEN', 'STATE', 'WORKER', 'TIME', 'COST', 'TASK'];
  const widths = head.map((h, i) => Math.max(h.length, ...body.map((r) => r[i]!.length)));
  const fmt = (r: string[], header = false) =>
    r.map((c, i) => {
      const cell = i === r.length - 1 ? c : c.padEnd(widths[i]!);
      return header ? dim(cell) : i === 2 ? stateColour(r[2]!, cell) : cell;
    }).join('  ');
  console.log([fmt(head, true), ...body.map((r) => fmt(r))].join('\n'));
  if (rows.some((r) => r.costEstimated)) console.log(dim('\n~ estimated from a price: the worker\'s CLI reported no cost'));
  if (total > rows.length) console.log(`\n${rows.length} of ${total} · --limit N for more · pitroom show <run> for one`);
  return 0;
}

export function cmdShow(p: Parsed): number {
  const meta = freshMeta(resolveRun(p.positional[0]));
  const dump = (name: string) => {
    // plain, compressed after the run, or (for a cleaned run) from the history
    const text = readRunFile(meta.id, name) ?? (name === 'changes.patch' ? archivedRun(meta.id)?.patch : undefined);
    process.stdout.write(text ?? `(no ${name}${name === 'events.jsonl' ? ': the raw stream was removed, the history keeps the steps' : ''})\n`);
  };
  if (has(p, 'patch')) dump('changes.patch');
  else if (has(p, 'events')) dump('events.jsonl');
  else if (has(p, 'json')) console.log(JSON.stringify(meta, null, 2));
  else if (isActive(meta.state)) console.log(progress(meta));
  else console.log(formatReport(meta, undefined, has(p, 'full') ? Infinity : 400));
  return 0;
}

export function cmdLs(p: Parsed): number {
  const group = flag(p, 'group');
  let ids = group ? groupIds(group) : listRunIds();
  if (has(p, 'running')) ids = ids.filter((id) => isActive(freshMeta(id).state));
  const metas = ids.slice(-20).map((id) => freshMeta(id));
  if (!metas.length) {
    console.log(has(p, 'running') ? 'nothing is running' : 'no runs yet');
    return 0;
  }
  console.log(table(metas));
  return 0;
}

export function cmdApply(p: Parsed): number {
  const group = flag(p, 'group');
  if (!group) {
    console.log(applyRun(freshMeta(resolveRun(p.positional[0])), has(p, 'allow-delete')));
    return 0;
  }
  // Apply a group's isolated patches in start order; stop at the first conflict.
  const pending = groupIds(group)
    .map((id) => freshMeta(id))
    .filter((m) => m.mode === 'isolate' && m.state === 'done' && m.changes?.length && !m.applied && !m.discarded);
  if (!pending.length) throw new UserError(`group "${group}" has no finished isolate patches to apply`);
  for (const [i, m] of pending.entries()) {
    try {
      console.log(applyRun(m, has(p, 'allow-delete')));
    } catch (e) {
      const rest = pending.slice(i + 1).map((r) => r.id);
      console.log(`✘ ${m.id}: ${(e as Error).message}`);
      if (rest.length) console.log(`   not applied yet: ${rest.join(' ')}`);
      if (!(e instanceof DeletionRefused)) {
        console.log(`   resolve it (e.g. pitroom run --continue ${m.id} "rebase your change on the current tree"), then apply the rest`);
      }
      return 1;
    }
  }
  return 0;
}

export function cmdStop(p: Parsed): number {
  const ids = selectIds(p, () => [resolveRun(undefined)]);
  let stopped = 0;
  for (const id of ids) {
    const meta = stopRun(id);
    if (!meta) continue;
    console.log(`stopping ${meta.id} (${meta.state})`);
    stopped++;
  }
  if (!stopped) throw new UserError(ids.length === 1 ? `run ${ids[0]} is not active` : 'none of these runs is active');
  return 0;
}

function sinceMs(s: string | undefined): number | undefined {
  if (!s || s === 'all') return undefined;
  const m = /^(\d+)d$/.exec(s);
  if (!m) throw new UserError('--since takes 7d, 30d, … or all');
  return Date.now() - Number(m[1]) * 86_400_000;
}

const readStdin = () => (process.stdin.isTTY ? '' : fs.readFileSync(0, 'utf8'));

/**
 * A host status line: `--then CMD` runs the user's own status line command first (with the
 * same stdin) and keeps its output, then Pitroom's line follows when it has something to say.
 */
export function cmdStatusline(p: Parsed): number {
  const input = readStdin();
  const lines: string[] = [];
  const then = flag(p, 'then');
  if (then) {
    const r = process.platform === 'win32' ? spawnSync(then, { shell: true, input, encoding: 'utf8', timeout: 5000 }) : spawnSync('/bin/sh', ['-c', then], { input, encoding: 'utf8', timeout: 5000 });
    if (r.stdout?.trimEnd()) lines.push(r.stdout.trimEnd());
  }
  try {
    const own = statusLine();
    if (own) lines.push(own);
  } catch {
    // a status bar never shows an error
  }
  if (lines.length) console.log(lines.join('\n'));
  return 0;
}

/** A PostToolUse hook: a card shown to the user after each Bash `pitroom` command. */
export function cmdHookCard(): number {
  try {
    const cards = hookCards(readStdin());
    if (cards) {
      // systemMessage is for the user's screen where the host shows it; additionalContext reaches the
      // agent too, which tells the user when the host does not show hook messages.
      console.log(
        JSON.stringify({
          systemMessage: cards,
          hookSpecificOutput: { hookEventName: 'PostToolUse', additionalContext: `Pitroom, for the user:\n${cards}` },
        }),
      );
    }
  } catch {
    // never block or clutter the host's tool call
  }
  return 0;
}

/** Claude Code's Stop hook: what this session left in Pitroom (runs still going, changes not applied), once. */
export function cmdHookStop(): number {
  try {
    const reminder = stopReminder(readStdin());
    if (reminder) console.log(JSON.stringify({ hookSpecificOutput: { hookEventName: 'Stop', additionalContext: reminder } }));
  } catch {
    // never hold up or clutter the host's turn
  }
  return 0;
}

/** What each worker offers, next to your costs and your own usage. */
export function cmdModels(p: Parsed): number {
  const backend = p.positional[0];
  const table = modelTable({ backend, all: has(p, 'all') });
  console.log(has(p, 'json') ? JSON.stringify(table, null, 2) : formatModels(table));
  return 0;
}

/** SessionStart hook for hosts without a plugin root (Codex): runs the plugin's own session-start script. */
export function cmdHookStart(): number {
  const script = path.join(path.dirname(path.dirname(fileURLToPath(import.meta.url))), 'hooks', 'session-start.mjs');
  if (fs.existsSync(script)) spawnSync(process.execPath, [script], { stdio: ['ignore', 'inherit', 'ignore'], env: process.env });
  return 0; // never block or clutter the host's session
}

/** A starter config from what is installed. Proposes, and writes only with --yes. */
export function cmdInit(p: Parsed): number {
  const fallback = flag(p, 'fallback');
  const plan = planInit({ model: flag(p, 'model'), fallback: fallback === undefined ? undefined : fallback.split(',').map((s) => s.trim()).filter(Boolean) });
  const written = has(p, 'yes') ? writeInit(plan, has(p, 'force')) : undefined;
  console.log(has(p, 'json') ? JSON.stringify({ ...plan, written }, null, 2) : formatInit(plan, written));
  return 0;
}

export function cmdSavings(p: Parsed): number {
  const since = flag(p, 'since') ?? 'all';
  settleLedger(); // finished runs whose process died before their ledger line
  const t = totals(readLedger(sinceMs(since)));
  if (has(p, 'models')) {
    const by = new Map<string, { runs: number; tokens: number; returned: number; cost: number; estimated: boolean; saved: number }>();
    for (const e of readLedger(sinceMs(since))) {
      const key = `${e.backend ?? '?'}  ${e.model ?? '(default model)'}`;
      const a = by.get(key) ?? { runs: 0, tokens: 0, returned: 0, cost: 0, estimated: false, saved: 0 };
      by.set(key, { runs: a.runs + 1, tokens: a.tokens + e.tokens, returned: a.returned + e.returned, cost: a.cost + e.workerCost, estimated: a.estimated || !!e.costEstimated, saved: a.saved + e.saved });
    }
    const width = Math.max(12, ...[...by.keys()].map((k) => k.length));
    console.log(`${'worker  model'.padEnd(width)}  ${'runs'.padStart(5)} ${'processed'.padStart(10)} ${'returned'.padStart(9)} ${'cost'.padStart(8)} ${'saved'.padStart(8)}`);
    for (const [key, a] of [...by].sort((x, y) => y[1].runs - x[1].runs)) {
      console.log(`${key.padEnd(width)}  ${String(a.runs).padStart(5)} ${compact(a.tokens).padStart(10)} ${compact(a.returned).padStart(9)} ${`${a.estimated ? '~' : ''}${usd(a.cost)}`.padStart(8)} ${usd(a.saved).padStart(8)}`);
    }
    if ([...by.values()].some((a) => a.estimated)) console.log(dim('\n~ the cost is estimated from a price, in part or in all: the worker\'s CLI reported none'));
    return 0;
  }
  const period = since === 'all' ? 'all time' : `last ${since.replace('d', ' days')}`;
  if (has(p, 'json')) {
    console.log(JSON.stringify({ period, ...t, price: primaryPrice() }, null, 2));
    return 0;
  }
  console.log(`pitroom savings · ${period}
  delegated tasks     ${t.runs}
  tokens offloaded    ${compact(t.tokens)}
  returned to primary ~${compact(t.returned)}${t.ratio ? `  (${Math.round(t.ratio)}× compression)` : ''}
  worker cost         ${usd(t.workerCost)}
  est. saved          ${usd(t.saved)}  (vs ${primaryPrice().name} list prices)`);
  const out = flag(p, 'card');
  if (out) {
    fs.writeFileSync(out, card(t, period));
    console.log(`card written to ${path.resolve(out)}`);
  }
  if (has(p, 'badge')) console.log(`![pitroom](${badgeUrl(t)})`);
  return 0;
}

const MCP_ICON: Record<string, string> = { added: '✔', updated: '✔', already: '·', removed: '✔', 'not-found': '·', failed: '✘', 'would-add': '→' };

export function cmdInstall(p: Parsed): number {
  const mcp = has(p, 'mcp') || has(p, 'client');
  if (has(p, 'dry-run') && !mcp) throw new UserError('--dry-run goes with --mcp');
  if (has(p, 'no-skills') && !mcp) throw new UserError('--no-skills goes with --mcp: without it install links the skills');
  let only;
  try {
    only = parseClients(flag(p, 'client'));
  } catch (e) {
    throw new UserError((e as Error).message);
  }
  // the launcher comes first: it is what the MCP clients are told to run
  if (!has(p, 'dry-run')) for (const line of install({ copy: has(p, 'copy'), force: has(p, 'force'), skills: !has(p, 'no-skills') })) console.log(line);
  if (!mcp) return 0;
  const results = installMcp({ only, dryRun: has(p, 'dry-run'), force: has(p, 'force') });
  console.log(`\nMCP clients (pitroom mcp):`);
  for (const r of results) console.log(`${MCP_ICON[r.state] ?? '•'} ${r.name}: ${r.message}`);
  if (results.every((r) => r.state === 'not-found')) {
    console.log('no MCP client found: add the server by hand (see the README), or install a client first');
  } else if (results.some((r) => r.state === 'added' || r.state === 'updated')) {
    console.log('restart those clients (or start a new session) so they pick the server up');
  }
  return results.some((r) => r.state === 'failed') ? 1 : 0;
}

export function cmdUninstall(): number {
  for (const line of uninstall()) console.log(line);
  const mcp = uninstallMcp();
  for (const r of mcp) console.log(`${MCP_ICON[r.state] ?? '•'} ${r.name}: ${r.message}`);
  return mcp.some((r) => r.state === 'failed') ? 1 : 0;
}

export function cmdConfig(p: Parsed): number {
  const { warnings } = loadConfig();
  const eff = effective();
  if (has(p, 'json')) {
    console.log(JSON.stringify({ path: configPath(), settings: eff, warnings }, null, 2));
    return 0;
  }
  console.log(`config file: ${configPath()}${fs.existsSync(configPath()) ? '' : ' (not present)'}`);
  for (const [key, s] of Object.entries(eff)) {
    const v = Array.isArray(s.value)
      ? s.value.join(', ') || '—'
      : s.value && typeof s.value === 'object'
        ? Object.entries(s.value).map(([k, m]) => `${k}=${m}`).join(', ') || '—'
      : s.value === undefined
        ? key === 'model'
          ? "the worker's default"
          : '—'
        : String(s.value);
    console.log(`  ${key.padEnd(15)} ${v}  (${s.source})`);
  }
  for (const w of warnings) console.log(`! ${w}`);
  return 0;
}

export function cmdClean(p: Parsed): number {
  const days = Number(flag(p, 'days') ?? 14);
  const cutoff = Date.now() - days * 86_400_000;
  const old = listRunIds().filter((id) => {
    const m = freshMeta(id);
    const pendingPatch = m.mode === 'isolate' && !m.applied && !m.discarded && m.changes?.length;
    return TERMINAL.includes(m.state) && Date.parse(m.startedAt) < cutoff && !pendingPatch;
  });
  if (!has(p, 'yes')) {
    console.log(`${old.length} run(s) older than ${days} days would be removed (unapplied isolate patches are kept). Re-run with --yes.`);
    return 0;
  }
  for (const id of old) {
    const m: RunMeta = readMeta(id);
    if (m.mode === 'isolate' && !m.discarded && !m.applied) discardRun(m);
    recordRun(m); // the history keeps what the directory held
    fs.rmSync(runDir(id), { recursive: true, force: true });
  }
  const snapshots = pruneSnapshots(Date.now(), 0);
  console.log(`removed ${old.length} run(s)${snapshots ? ` and ${snapshots} read snapshot${snapshots === 1 ? '' : 's'}` : ''}; the history and the savings ledger are kept`);
  return 0;
}

export const cmdRevert = (p: Parsed) => (console.log(revertRun(freshMeta(resolveRun(p.positional[0])))), 0);
export const cmdDiscard = (p: Parsed) => (console.log(discardRun(freshMeta(resolveRun(p.positional[0])))), 0);
