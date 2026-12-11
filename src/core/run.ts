// Run lifecycle, independent of the worker CLI:
// prepare → snapshot / isolated copy → attempt targets in order → finalize
// (changes, reference checks, verify, receipt). Everything CLI-specific goes
// through the Backend adapter.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { getBackend, readsOwnSnapshot } from '../backends/index.js';
import type { Backend, Failure, Mode, Target } from '../backends/types.js';
import { applyPatch, canonical, changedFiles, createIsolatedCopy, diffTrees, linkIntoWorktree, removeIsolatedCopy, repoRoot, snapshotTree } from '../vcs/git.js';
import { resolveChain } from './chain.js';
import { effective } from './config.js';
import { DeletionRefused, UserError } from './errors.js';
import { spawnWorker, type ProcessResult } from './process.js';
import { parseAudit, parseStatus, parseVerdict } from './answers.js';
import { activeCooldown, cooldownKey, recordCooldown, untilText } from './cooldown.js';
import { READ_IN, type ReadIn, backToProject, readSnapshot, restoreSnapshot, wantSnapshot } from './snapshot.js';
import { auditRate, auditTask, auditable, auditors, fixTask, focusedRate, sampled, wantsFix } from './audit.js';
import { type WorkKind, workerRecord } from './history.js';
import { withinBudget } from './budget.js';
import { rankChain } from './rank.js';
import { notifyEnded } from './notify.js';
import { refreshInBackground } from './prices.js';
import { brief, loadPlan, planName, planTask } from './plan.js';
import { fill, loadTemplate } from './templates.js';
import { acquireWriteLock, releaseSlot, releaseWriteLock, tryAcquireSlot } from './slots.js';
import { buildPrompt } from './prompt.js';
import { projectMap } from './repomap.js';
import { addUsage, costAt, estimateTokens, record, savedUsd, usd, workerPrice } from './receipt.js';
import { extractRefs, verifyRefs } from './refs.js';
import { findSecretFiles, findSecretFilesInTree, secretWarning } from './secrets.js';
import { formatReport } from './report.js';
import { type RunMeta, STOP_FILE, freshMeta, isActive, isAlive, newRunId, readMeta, requestStop, runDir, runFile, worktreesDir, writeMeta } from './store.js';
import { describeTarget, sameTarget } from './target.js';

declare const __VERSION__: string;
export const VERSION = typeof __VERSION__ === 'string' ? __VERSION__ : '0.0.0-dev';

export interface RunOptions {
  mode: Mode;
  task: string;
  dir: string;
  files: string[];
  link: string[];
  worker?: string;
  model?: string;
  /** A worker from the config's "tiers"; -W wins. */
  tier?: string;
  /** Reasoning-effort level for the worker (low, medium, high, xhigh, …), applied as `model#level`. */
  effort?: string;
  /** `--plan PLAN --step N`: implement one task of an implementation plan. */
  plan?: { file: string; step: number };
  timeoutSec: number;
  verify?: string;
  /** `--verify-fix N`: fix rounds a failed check of a change gets (default: the config's `verifyFix`). */
  verifyFix?: number;
  /** `--max-cost USD`: what the run's workers may cost (default: the config's `maxCost`). */
  maxCost?: number;
  /** Set on each run of a race (`--race N`): how many race. */
  race?: number;
  /** `--map` / `--no-map`: a map of the project in the prompt (default: the config's `repoMap`). */
  map?: boolean;
  continueFrom?: string;
  allowNonGit: boolean;
  web: boolean;
  noFallback: boolean;
  /** Fallbacks of its own instead of the config's (an audit's: every other auditor). */
  fallbackTo?: string[];
  group?: string;
  /** `--in-place`: a read run reads the directory itself, never a clean snapshot (see snapshot.ts). */
  inPlace?: boolean;
  /** Set when Pitroom audits a run's answer (see audit.ts). */
  audit?: { of: string };
  /** Set when Pitroom asks a disputed answer's worker to correct it (see audit.ts `wantsFix`). */
  fix?: { of: string };
  /** This run's own audit chance, 0 to 1: --audit is 1, --no-audit is 0. */
  auditRate?: number;
  /** The answer cache's key, stored on the run so a later identical question finds it (see cache.ts). */
  cache?: { key: string; state: string; where?: 'snapshot' | 'project' };
  /** Set by `pitroom review`. */
  review?: { of: string; kind: 'task' | 'fix' | 'range'; packageFile: string; plan?: RunMeta['plan'] };
}

/** The worker's task. For --plan: the implementer template around one plan task. */
/** The Claude Code session this run is started from (its Bash commands and MCP servers get the id), if any. */
function agentSession(): string | undefined {
  const id = process.env.CLAUDE_CODE_SESSION_ID;
  return id && /^[\w-]{8,100}$/.test(id) ? id : undefined;
}

function planWork(o: RunOptions): { task: string; tier?: string; plan?: RunMeta['plan']; brief?: string } {
  if (!o.plan) return { task: o.task.trim(), tier: o.tier };
  if (o.continueFrom) throw new UserError("a follow-up continues its parent's task; drop --plan/--step");
  if (o.mode === 'read') throw new UserError('--plan runs implement a task: add -i (an isolated copy, recommended) or -w');
  const plan = loadPlan(o.plan.file);
  const t = planTask(plan, o.plan.step);
  const text = brief(plan, t);
  const task = fill(loadTemplate('implementer'), {
    PLAN_FILE: plan.file,
    STEP: String(t.step),
    TITLE: t.title,
    BRIEF: text.trim(),
    NOTES: o.task.trim() || '(none)',
  });
  // The task's **Worker:** tier applies when the primary names no worker or tier.
  const tier = o.tier ?? (o.worker ? undefined : t.tier);
  return { task, tier, plan: { file: plan.file, step: t.step, title: t.title }, brief: text };
}

/** Validates options and writes the initial run record. Does not start the worker. */
export function prepareRun(o: RunOptions): RunMeta {
  if (process.env.PITROOM_ACTIVE === '1') {
    throw new UserError('refusing to delegate from inside a Pitroom worker (no recursive delegation)', 3);
  }
  const work = planWork(o);
  if (!work.task) throw new UserError('empty task');
  const warnings: string[] = [];
  let parent: RunMeta | undefined;
  let worker: Target;
  let fallback: Target[];

  if (o.continueFrom) {
    parent = readMeta(o.continueFrom);
    if (o.worker || o.tier || o.effort) throw new UserError('a follow-up runs on the same worker as its parent; drop --worker/--tier/--effort');
    if (!parent.sessionId) throw new UserError(`run ${parent.id} has no worker session to continue`, 3);
    if (parent.mode === 'isolate' && (!parent.worktree || !fs.existsSync(parent.worktree))) {
      throw new UserError(`the isolated copy of run ${parent.id} is gone (applied or discarded)`, 3);
    }
    // Sessions live inside one CLI: follow-ups (and their fallbacks) stay on the parent's backend.
    const ran = parent.ran ?? parent.worker;
    worker = o.model ? { ...ran, model: o.model } : ran;
    fallback = o.noFallback ? [] : parent.fallback.filter((t) => t.backend === ran.backend);
  } else {
    const chain = resolveChain({ worker: o.worker, model: o.model, tier: work.tier, effort: o.effort, noFallback: o.noFallback || !!o.fallbackTo });
    ({ worker, fallback } = chain);
    if (o.fallbackTo && !o.noFallback) fallback = o.fallbackTo.map((w) => resolveChain({ worker: w, noFallback: true }).worker);
    warnings.push(...chain.warnings);
    // a worker you named (-W, -m, a tier, a plan task's tier, an audit's) is not reordered
    if (effective().rankWorkers.value && !o.worker && !o.model && !work.tier && fallback.length) {
      const since = Date.now() - 30 * 86_400_000;
      // by the record of the same kind of work: an answer, a change or a review
      const work: WorkKind = o.review ? 'review' : o.mode === 'read' ? 'research' : 'change';
      const ranked = rankChain([worker, ...fallback], (t) => workerRecord(t.backend, t.model, since, work), work === 'change' ? 'changes' : work);
      [worker, ...fallback] = ranked.chain as [Target, ...Target[]];
      if (ranked.note) warnings.push(ranked.note);
    }
  }
  // the daily budget: once it is spent, only the free workers of the chain run (or none, and the run is refused)
  const budget = withinBudget([worker, ...fallback]);
  [worker, ...fallback] = budget.chain as [Target, ...Target[]];
  if (budget.warning) warnings.push(budget.warning);
  const backend = getBackend(worker.backend);
  if (parent && backend.capabilities.resume === 'none') {
    throw new UserError(`the ${backend.name} worker cannot continue sessions`, 3);
  }
  if (o.files.length && !backend.capabilities.attachFiles) {
    throw new UserError(`the ${backend.name} worker cannot attach files; put the content in the task`);
  }

  const mode = parent?.mode ?? o.mode;
  const dir = canonical(path.resolve(parent?.dir ?? o.dir));
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new UserError(`not a directory: ${dir}`);
  const root = repoRoot(dir);
  if (mode === 'isolate' && !root) throw new UserError('--isolate needs a git repository', 3);
  if (mode === 'write' && !root && !o.allowNonGit) {
    throw new UserError('--write outside a git repo cannot be tracked or reverted; pass --allow-non-git to accept that', 3);
  }
  const files = o.files.map((f) => path.resolve(f));
  for (const f of files) if (!fs.existsSync(f)) throw new UserError(`file not found: ${f}`);

  // A read run in a directory with secret-looking files reads a clean snapshot instead (made when it starts).
  const readIn = (READ_IN as string[]).includes(effective().readIn.value) ? (effective().readIn.value as ReadIn) : 'auto';
  // A worker (or fallback) whose CLI cannot be trusted to stay read-only gets a snapshot of its own when it runs
  // (ownSnapshot); where that is not done, say so.
  const untrusted = [worker, ...fallback].map((t) => getBackend(t.backend)).find(readsOwnSnapshot);
  const snap = mode === 'read' && !o.review && !o.inPlace && !parent ? wantSnapshot(readIn, root, dir) : undefined;
  if (untrusted && mode === 'read' && !parent && (o.review || o.inPlace || !root)) {
    warnings.push(`this read run is not in a snapshot${root ? '' : ' (not a git repository)'}, and ${untrusted.name} does not reliably stay read-only: it could change files here`);
  }
  if (parent?.snapshot?.dir && !fs.existsSync(parent.snapshot.dir)) {
    // a run's own snapshot (a worker that may write) is made again from its tree; a shared one is not the run's to remake
    let restored = false;
    if (parent.snapshot.private && root && parent.snapshot.tree) {
      try {
        restoreSnapshot(root, parent.snapshot.dir, parent.snapshot.tree);
        restored = true;
        warnings.push(`the snapshot run ${parent.id} read was cleaned up and has been made again from the same state (anything its worker wrote there is gone)`);
      } catch {
        // gone for good: say so below
      }
    }
    if (!restored) throw new UserError(`the read snapshot of run ${parent.id} is gone (cleaned up); ask the question again as a new run`, 3);
  }
  // Said once per run, on the report and when it starts in the background.
  if (!parent && !snap && !process.env.PITROOM_NO_SECRET_WARNING) {
    const secrets = mode === 'isolate' && root ? findSecretFilesInTree(root, dir) : findSecretFiles(dir);
    const note = secretWarning(secrets, mode);
    if (note) warnings.push(note);
  }

  const meta: RunMeta = {
    id: newRunId(),
    version: VERSION,
    mode,
    task: work.task,
    dir,
    cwd: parent?.cwd ?? dir,
    repoRoot: root,
    worker,
    fallback,
    parent: parent?.id,
    group: o.group ?? parent?.group ?? (work.plan ? planName(work.plan.file) : undefined),
    sessionId: parent?.sessionId,
    agentSession: parent?.agentSession ?? agentSession(),
    files,
    link: parent?.link ?? o.link,
    timeoutSec: o.timeoutSec,
    verify: o.verify,
    // a read run's worker cannot change what the check found
    verifyFix: o.verify && mode !== 'read' ? (o.verifyFix ?? effective().verifyFix.value) || undefined : undefined,
    maxCost: o.maxCost ?? effective().maxCost.value,
    race: o.race,
    // a follow-up's session has found its way already; audits, reviews and corrections bring what to read
    map: (o.map ?? effective().repoMap.value) && !parent && !o.audit && !o.review && !o.fix ? true : undefined,
    web: o.web || !!parent?.web,
    state: 'queued',
    startedAt: new Date().toISOString(),
    warnings,
    // Follow-ups in an isolated copy accumulate into one patch against the original snapshot.
    baseTree: parent?.mode === 'isolate' ? parent.baseTree : undefined,
    worktree: parent?.mode === 'isolate' ? parent.worktree : undefined,
    reviewOf: o.review?.of,
    auditOf: o.audit?.of,
    fixOf: o.fix?.of,
    auditRate: o.auditRate,
    inPlace: o.inPlace || undefined,
    cache: o.cache,
    snapshot: parent?.snapshot ?? (snap ? { dir: '', tree: '', left: snap.secrets } : undefined),
    plan: work.plan ?? o.review?.plan ?? parent?.plan,
    reviewKind: o.review?.kind,
    packageFile: o.review?.packageFile,
  };
  writeMeta(meta);
  if (mode === 'write' && root) {
    // Parallel writers would claim each other's edits: one --write run per repository.
    try {
      acquireWriteLock(root, meta.id);
    } catch (e) {
      fs.rmSync(runDir(meta.id), { recursive: true, force: true });
      throw e;
    }
  }
  fs.writeFileSync(runFile(meta.id, 'task.md'), `${meta.task}\n`);
  if (work.brief) fs.writeFileSync(runFile(meta.id, 'brief.md'), work.brief);
  return meta;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits for a model slot (see slots.ts). Resolves undefined if stopped while queued. */
async function waitForSlot(meta: RunMeta): Promise<string | undefined> {
  let stopped = false;
  const stop = () => {
    stopped = true;
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  try {
    const max = effective().maxParallel.value;
    for (;;) {
      const slot = tryAcquireSlot(meta.id, max);
      if (slot) return slot;
      if (stopped) return undefined;
      await sleep(1000);
      if (stopped) return undefined;
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
}

export function startInBackground(meta: RunMeta): RunMeta {
  const script = process.argv[1];
  if (!script) throw new Error('cannot locate the pitroom executable');
  // written before the process starts: it reads the record, and must see this
  meta.background = true;
  writeMeta(meta);
  const child = spawn(process.execPath, [script, '__exec', meta.id], {
    detached: true,
    stdio: 'ignore',
    cwd: meta.dir,
    env: process.env,
  });
  child.unref();
  meta.pid = child.pid;
  writeMeta(meta);
  return meta;
}

/** Runs the worker to completion (foreground, or inside the detached `__exec` process). */
export async function execute(meta: RunMeta): Promise<RunMeta> {
  meta.pid = process.pid;
  meta.state = 'queued';
  writeMeta(meta);
  let result: ProcessResult = { code: null, timedOut: false, stopped: false };
  const slot = await waitForSlot(meta);
  if (!slot) return finalize(meta, { code: null, timedOut: false, stopped: true });
  meta.state = 'running';
  meta.startedAt = new Date().toISOString(); // time in queue is not worker time
  writeMeta(meta);
  try {
    prepareTree(meta);
    if (meta.map) writeMap(meta);
    writeMeta(meta);
    const planned: Planned = { snapshot: meta.snapshot && { ...meta.snapshot }, cwd: meta.cwd };
    let lastFailure: Failure | undefined;

    const chain: Target[] = [];
    for (const t of [meta.worker, ...meta.fallback]) if (!chain.some((c) => sameTarget(c, t))) chain.push(t);
    for (let i = 0; i < chain.length; i++) {
      const target = chain[i]!;
      const backend = getBackend(target.backend);
      // A model that said "rate limited" a moment ago is skipped while a fallback is left to run.
      const cooling = activeCooldown(cooldownKey(target, backend));
      if (cooling && chain.slice(i + 1).some((t) => !activeCooldown(cooldownKey(t, getBackend(t.backend))))) {
        (meta.attempts ??= []).push({ target: describeTarget(target), error: `cooling down ${untilText(cooling)}: ${cooling.reason}`, skipped: true });
        writeMeta(meta);
        continue;
      }
      const place = readPlace(meta, backend, planned, i + 1);
      if (place.error) {
        // like a failed attempt that did no work: the next worker runs, and the last one's reason is the run's error
        if (i === chain.length - 1) {
          // the run failed as the worker before it did (its rate limit stays one), or, when none ran, says nothing
          // about any worker and stays out of their records (history.ts)
          meta.error = lastFailure ? `${lastFailure.message}; then ${place.error}` : place.error;
          if (lastFailure) meta.failureKind = lastFailure.kind;
          else meta.noAttempt = true;
          break;
        }
        (meta.attempts ??= []).push({ target: describeTarget(target), error: place.error });
        writeMeta(meta);
        continue;
      }
      meta.ran = target;
      writeMeta(meta);
      const own = meta.snapshot?.private && readsOwnSnapshot(backend);
      const before = own ? (place.before ?? changedIn(meta.snapshot!.dir)) : [];
      result = await attempt(meta, backend, target);
      if (own) strayWrites(meta, backend, before);
      // the cap is the run's: no fallback spends past it
      if (result.timedOut || result.stopped || result.spawnError || result.capped) break;
      const why = retryableFailure(meta, backend, result);
      if (!why) break;
      lastFailure = why;
      if (why.kind === 'rate-limited') recordCooldown(cooldownKey(target, backend), describeTarget(target), why.message);
      if (!target.model && backend.defaultModel) {
        // The CLI's default just failed: don't retry the same model under its explicit name.
        const failed = backend.defaultModel();
        for (let j = chain.length - 1; j > i; j--) {
          if (chain[j]!.backend === target.backend && chain[j]!.model === failed) chain.splice(j, 1);
        }
      }
      if (i === chain.length - 1) break;
      if (why.partial) handOver(meta, backend, target);
      (meta.attempts ??= []).push({ target: describeTarget(target), error: why.message, ...(why.partial ? { partial: true as const } : {}) });
      for (const f of ['events.jsonl', 'stderr.log']) {
        const from = runFile(meta.id, f);
        if (fs.existsSync(from)) fs.renameSync(from, runFile(meta.id, f.replace('.', `.attempt-${i + 1}.`)));
      }
      writeMeta(meta);
    }
    if (!result.spawnError) result = await fixUntilVerified(meta, result);
    // also a fix round's: its worker could be gone by then
    if (result.spawnError) {
      const b = getBackend((meta.ran ?? meta.worker).backend);
      meta.error = `${result.spawnError} (install ${b.name} or set PITROOM_${b.id.toUpperCase()}_BIN)`;
    }
  } catch (e) {
    meta.error ??= (e as Error).message;
  } finally {
    releaseSlot(slot, meta.id);
  }
  const done = finalize(meta, result);
  autoAudit(done);
  return done;
}

/** Starts the audit of a finished run when the sample takes it. An audit is a bonus: it never fails or delays the run. */
function autoAudit(meta: RunMeta): void {
  try {
    if (!auditable(meta, read(runFile(meta.id, 'summary.md')))) return;
    let rate = auditRate(meta);
    if (meta.auditRate === undefined && effective().auditFocus.value) {
      const ran = meta.ran ?? meta.worker;
      const focus = focusedRate(rate, meta.task, workerRecord(ran.backend, meta.resolvedModel ?? ran.model, Date.now() - 30 * 86_400_000, 'research'));
      rate = focus.rate;
      if (focus.why.length) {
        meta.auditFocus = { rate, why: focus.why };
        writeMeta(meta);
      }
    }
    if (!sampled(meta, rate)) return;
    startAudit(meta);
  } catch {
    // not audited
  }
}

/**
 * Starts an audit of a finished read run in the background: another worker re-checks the answer. `worker` names it
 * (else `auditors`, the others its fallbacks); undefined when no other worker is configured to do it.
 */
export function startAudit(meta: RunMeta, worker?: string): RunMeta | undefined {
  const answer = read(runFile(meta.id, 'summary.md'));
  const [auditor, ...others] = worker ? [worker] : auditors(meta);
  if (!auditor) return undefined;
  const a = prepareRun({
    mode: 'read',
    task: auditTask(meta, answer),
    dir: meta.dir,
    files: [],
    link: [],
    worker: auditor,
    timeoutSec: Math.min(meta.timeoutSec, 15 * 60),
    allowNonGit: true,
    web: false,
    // the other auditors, never the worker being audited; one you named has none
    noFallback: !!worker,
    fallbackTo: others,
    group: meta.group,
    audit: { of: meta.id },
  });
  meta.audit = { id: a.id, state: 'running' };
  writeMeta(meta);
  startInBackground(a);
  return a;
}

/** Puts an audit's outcome on the audited run, which the dashboard and `pitroom show` read it from. */
function settleAudit(a: RunMeta): void {
  try {
    const target = readMeta(a.auditOf!);
    target.audit = { id: a.id, state: a.state, verdict: a.state === 'done' ? a.auditVerdict : undefined, disputed: a.state === 'done' ? a.auditDisputed : undefined };
    writeMeta(target);
    startFix(target);
  } catch {
    // the audited run is gone
  }
}

/**
 * A disputed answer goes back to the worker that gave it (config `auditFix`): a follow-up in its own session, which
 * still holds what it read, with the disputed claims to check. Like an audit, a bonus: it never fails the audit.
 */
function startFix(target: RunMeta): void {
  try {
    const ran = target.ran ?? target.worker;
    if (!wantsFix(target, getBackend(ran.backend).capabilities.resume !== 'none')) return;
    const f = prepareRun({
      mode: target.mode,
      task: fixTask(target.audit!.disputed!),
      dir: target.dir,
      files: [],
      link: [],
      timeoutSec: target.timeoutSec,
      continueFrom: target.id,
      allowNonGit: true,
      web: false,
      noFallback: false,
      fix: { of: target.id },
    });
    target.audit = { ...target.audit!, fix: f.id };
    writeMeta(target);
    startInBackground(f);
  } catch {
    // not corrected: the session or the snapshot is gone
  }
}

function prepareTree(meta: RunMeta): void {
  const root = meta.repoRoot;
  if (root && meta.mode === 'write') meta.baseTree = snapshotTree(root);
  if (root && meta.mode === 'isolate' && !meta.worktree) {
    meta.baseTree = snapshotTree(root);
    meta.worktree = path.join(worktreesDir(), meta.id);
    createIsolatedCopy(root, meta.baseTree, meta.worktree);
    meta.cwd = path.join(meta.worktree, path.relative(root, meta.dir));
    const linked = linkIntoWorktree(root, meta.worktree, meta.link);
    if (linked.length) meta.warnings.push(`linked into the isolated copy (shared with your tree): ${linked.join(', ')}`);
  }
}

/** The project's map for the prompt (repomap.ts); a run without one still runs, and says so. */
function writeMap(meta: RunMeta): void {
  try {
    // the task decides where the map's detail goes (a plan task's brief included)
    fs.writeFileSync(runFile(meta.id, 'map.md'), projectMap(meta.dir, meta.task, effective().repoMapTokens.value));
  } catch (e) {
    meta.warnings.push(`no project map in the prompt: ${(e as Error).message.slice(0, 120)}`);
  }
}

/** Where a read run was meant to read before any worker that may write got a snapshot of its own. */
interface Planned {
  snapshot?: RunMeta['snapshot'];
  cwd: string;
  /** The last snapshot of the run's own, and where in it the worker reads. */
  own?: { snapshot: NonNullable<RunMeta['snapshot']>; cwd: string };
}

/**
 * Where a read run's worker reads, settled just before each attempt: the clean snapshot planned for it (secret-looking
 * files, readIn), made on first use and shared; for a worker that may write, a snapshot of the run's own. A worker
 * after it goes back to the planned place, so it never reads what the other one wrote. Says why the worker cannot
 * run, if it cannot, and what was already changed in its own snapshot when that is known without looking.
 */
function readPlace(meta: RunMeta, backend: Backend, planned: Planned, attemptNo: number): { error?: string; before?: string[] } {
  const root = meta.repoRoot;
  if (!root || meta.mode !== 'read') return {};
  if (readsOwnSnapshot(backend)) return ownSnapshot(meta, root, backend, planned, attemptNo);
  if (meta.snapshot?.private && !meta.parent) {
    meta.snapshot = planned.snapshot && { ...planned.snapshot };
    meta.cwd = planned.cwd;
  }
  if (meta.snapshot && !meta.snapshot.dir) {
    sharedSnapshot(meta, root);
    // made once: a later worker going back to the planned place finds it made
    planned.snapshot = meta.snapshot && { ...meta.snapshot };
    planned.cwd = meta.cwd;
  }
  return {};
}

function ownSnapshot(meta: RunMeta, root: string, backend: Backend, planned: Planned, attemptNo: number): { error?: string; before?: string[] } {
  // a follow-up reads the snapshot its parent had; --in-place and reviews read the directory (prepareRun warned)
  if (meta.parent || meta.inPlace || meta.reviewOf) return {};
  // an earlier attempt's own snapshot is reused only while nothing was written in it
  if (planned.own && !changedIn(planned.own.snapshot.dir).length) {
    meta.snapshot = { ...planned.own.snapshot };
    meta.cwd = planned.own.cwd;
    return { before: [] };
  }
  const left = planned.snapshot?.left ?? [];
  try {
    const s = readSnapshot(root, planned.own ? `${meta.id}-${attemptNo}` : meta.id);
    meta.snapshot = { dir: s.dir, tree: s.tree, left, private: true };
    meta.cwd = path.join(s.dir, path.relative(root, meta.dir));
    if (!fs.existsSync(meta.cwd)) meta.cwd = s.dir;
    planned.own = { snapshot: { ...meta.snapshot }, cwd: meta.cwd };
    const note = `${backend.name} reads a snapshot of your project of its own (it does not reliably stay read-only)`;
    if (!meta.warnings.some((w) => w.startsWith(note))) {
      meta.warnings.push(`${note}${left.length ? `; the secret-looking files (${left.slice(0, 3).join(', ')}${left.length > 3 ? ', …' : ''}) and git-ignored files are not in it` : ''}`);
    }
    return { before: s.created ? [] : undefined };
  } catch (e) {
    return { error: `could not make a snapshot for ${backend.name} (${(e as Error).message.slice(0, 120)}), and it does not reliably stay read-only, so it does not read the project itself` };
  }
}

/** The files git sees changed in a snapshot; none when it cannot tell. */
function changedIn(dir: string): string[] {
  try {
    return changedFiles(dir);
  } catch {
    return [];
  }
}

/** What a worker that may write left in its own snapshot during its attempt: the files changed since `before`. */
function strayWrites(meta: RunMeta, backend: Backend, before: string[]): void {
  const earlier = new Set(before);
  const files = changedIn(meta.snapshot!.dir).filter((f) => !earlier.has(f));
  if (!files.length || meta.warnings.some((w) => w.startsWith('READ-ONLY VIOLATION'))) return;
  const shown = files.slice(0, 5).join(', ') + (files.length > 5 ? `, +${files.length - 5} more` : '');
  meta.warnings.push(`READ-ONLY VIOLATION: ${backend.name} wrote in its read-only snapshot (not in your project; no other worker reads it): ${shown}`);
}

function sharedSnapshot(meta: RunMeta, root: string): void {
  const snapshot = meta.snapshot!;
  const shown = snapshot.left.slice(0, 3).join(', ') + (snapshot.left.length > 3 ? `, +${snapshot.left.length - 3} more` : '');
  try {
    const s = readSnapshot(root);
    snapshot.dir = s.dir;
    snapshot.tree = s.tree;
    meta.cwd = path.join(s.dir, path.relative(root, meta.dir));
    if (!fs.existsSync(meta.cwd)) meta.cwd = s.dir;
    if (shown) meta.warnings.push(`read in a clean snapshot of your project: the secret-looking files (${shown}) and git-ignored files are not in it; --in-place reads the directory itself`);
  } catch (e) {
    // not worth failing the run: read the directory, and say what is exposed
    meta.snapshot = undefined;
    meta.warnings.push(`could not make a clean snapshot (${(e as Error).message.slice(0, 120)}): the worker reads the directory itself${shown ? `, where secret-looking files sit (${shown})` : ''}`);
  }
}

/** Runs the worker once; `prompt` replaces the task's (a fix round's, which continues the session). */
function attempt(meta: RunMeta, backend: Backend, target: Target, prompt?: string): Promise<ProcessResult> {
  const inv = backend.invocation({
    mode: meta.mode,
    prompt: prompt ?? buildPrompt(meta.mode, meta.handoff ? `${meta.task}\n\n${meta.handoff}` : meta.task, !!meta.parent, !!meta.auditOf, meta.map ? read(runFile(meta.id, 'map.md')) : undefined),
    cwd: meta.cwd,
    model: target.model,
    sessionId: meta.sessionId,
    files: meta.files,
    web: !!meta.web,
    title: `pitroom ${meta.mode}: ${meta.task.replace(/\s+/g, ' ').slice(0, 60)}`,
    project: meta.repoRoot && (meta.snapshot?.dir ?? meta.worktree) && meta.cwd !== meta.dir ? { root: meta.repoRoot, copy: (meta.snapshot?.dir ?? meta.worktree)! } : undefined,
  });
  return spawnWorker(inv, {
    cwd: meta.cwd,
    stdoutFile: runFile(meta.id, 'events.jsonl'),
    stderrFile: runFile(meta.id, 'stderr.log'),
    timeoutSec: meta.timeoutSec,
    overCap: meta.maxCost === undefined ? undefined : capWatch(meta, backend, target),
  });
}

/** How often at most the cost cap reads the whole stream again (it is checked every second, read only when it grew). */
const CAP_PARSE_MS = 5000;

/**
 * Whether the run has reached its cost cap, for spawnWorker's watch. The stream is parsed again only when it has grown
 * and CAP_PARSE_MS have passed (a long run's stream can be tens of MB). A cap of 0 stops a worker at its first cost:
 * a free one runs on.
 */
function capWatch(meta: RunMeta, backend: Backend, target: Target): () => boolean {
  let size = -1;
  let at = 0;
  let over = false;
  return () => {
    let now = 0;
    try {
      now = fs.statSync(runFile(meta.id, 'events.jsonl')).size;
    } catch {
      return false;
    }
    if (now === size || Date.now() - at < CAP_PARSE_MS) return over;
    size = now;
    at = Date.now();
    const spent = costSoFar(meta, backend, target) ?? 0;
    over = meta.maxCost === 0 ? spent > 0 : spent >= meta.maxCost!;
    return over;
  };
}

/**
 * What the run's workers have cost so far, USD: the turns before (a worker a limit stopped, earlier fix rounds) and
 * the current turn's stream, as the CLI reports it or estimated from a price. Undefined when the current turn's cost
 * cannot be told (a CLI that reports none, and no price for its model).
 */
function costSoFar(meta: RunMeta, backend: Backend, target: Target): number | undefined {
  let now: number | undefined;
  try {
    const run = backend.parse(read(runFile(meta.id, 'events.jsonl')));
    now = run.usage.cost;
    if (now === undefined) {
      const price = workerPrice(target.backend, run.model, target.model);
      if (price) now = costAt(run.usage, price);
    }
  } catch {
    return undefined; // a stream being written
  }
  if (now === undefined) return undefined;
  return now + (meta.priorUsage ? (meta.priorUsage.cost ?? meta.priorUsage.costEstimate ?? 0) : 0);
}

const read = (f: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : '');

/**
 * Worth retrying on the next target: the cause is the model/provider, and the worker did no work yet. A limit
 * (a used-up quota, a plan's session limit) can also come part way, after work: then the next worker takes the
 * task over (`partial`), since waiting hours for the limit to reset helps no one.
 */
function retryableFailure(meta: RunMeta, backend: Backend, res: ProcessResult): (Failure & { partial?: true }) | undefined {
  const run = backend.parse(read(runFile(meta.id, 'events.jsonl')));
  const f = backend.failure(run, read(runFile(meta.id, 'stderr.log')), res.code);
  if (!f || f.kind === 'other') return undefined;
  if (run.usage.steps === 0) return f;
  return f.kind === 'rate-limited' ? { ...f, partial: true } : undefined;
}

/**
 * A worker that hit a limit part way hands the task over: what it used stays part of the run's cost, and the next
 * one is told what it already changed (a read run's next worker starts over: its answer was not written yet).
 */
function handOver(meta: RunMeta, backend: Backend, target: Target): void {
  bankUsage(meta, target, backend.parse(read(runFile(meta.id, 'events.jsonl'))));
  if (meta.mode === 'read') return;
  let changed: string[] = [];
  try {
    const root = meta.mode === 'isolate' ? meta.worktree! : meta.repoRoot!;
    if (meta.baseTree) changed = diffTrees(root, meta.baseTree, snapshotTree(root, meta.mode === 'isolate' ? meta.link : [])).changes.map((c) => c.path);
  } catch {
    // the list is a help: the next worker still sees the files
  }
  const list = changed.length ? `: ${changed.slice(0, 30).join(', ')}${changed.length > 30 ? `, and ${changed.length - 30} more` : ''}` : '';
  meta.handoff =
    `Another worker started this task and stopped part way, at its usage limit. Its edits are already in the files${list}. ` +
    'Do not start over: check what it changed against the task, keep what is right, fix what is not, and finish the task.';
}

/** What a worker turn used, kept as part of the run's cost before its event stream makes way for the next turn's. */
function bankUsage(meta: RunMeta, target: Target, run: ReturnType<Backend['parse']>): void {
  const used = { ...run.usage };
  if (used.cost === undefined) {
    const price = workerPrice(target.backend, run.model, target.model);
    if (price) Object.assign(used, { costEstimate: costAt(used, price), costSource: price.source ?? 'config' });
  }
  meta.priorUsage = meta.priorUsage ? addUsage(meta.priorUsage, used) : used;
}

/**
 * A change whose --verify check fails goes back to the worker that made it, in its own session, with the end of the
 * check's output (config `verifyFix`, `--verify-fix N`: the rounds, default 1). It ends when the check passes, the
 * rounds are used up, or a round does not end well: then the work before it stands, and the check run on what is in
 * the files decides. The last check's result is the run's; finalize runs the check only when no round did.
 */
async function fixUntilVerified(meta: RunMeta, result: ProcessResult): Promise<ProcessResult> {
  const target = meta.ran;
  if (!meta.verify || !meta.verifyFix || !target) return result;
  const backend = getBackend(target.backend);
  for (let round = 1; ; round++) {
    if (result.timedOut || result.stopped || result.capped || meta.error || failureOf(meta, backend, result)) return result;
    const v = runVerify(meta);
    meta.verifyResult = v;
    writeMeta(meta);
    // a check that could not run (127) or was killed (null) is nothing a change can fix
    if (v.ok || v.code === null || v.code === 127 || round > meta.verifyFix) return result;
    if (fs.existsSync(runFile(meta.id, STOP_FILE))) return result;
    const done = backend.parse(read(runFile(meta.id, 'events.jsonl')));
    meta.sessionId = done.sessionId ?? meta.sessionId;
    const spent = meta.maxCost !== undefined ? costSoFar(meta, backend, target) : undefined;
    const why = !meta.sessionId
      ? 'its session is not known'
      : !inBudget(target)
        ? 'the daily budget ("budgetDaily") is spent'
        : spent !== undefined && (meta.maxCost === 0 ? spent > 0 : spent >= meta.maxCost!)
          ? `the run reached its cost cap (${usd(spent)} of ${usd(meta.maxCost!)})`
          : undefined;
    if (why) {
      meta.warnings.push(`the failed check was not sent back to the worker: ${why}`);
      return result;
    }
    const prompt = fixPrompt(meta, v.code);
    bankUsage(meta, target, done);
    fs.writeFileSync(runFile(meta.id, `summary.round-${round}.md`), done.finalText);
    for (const f of ['events.jsonl', 'stderr.log', 'verify.log']) {
      const from = runFile(meta.id, f);
      if (fs.existsSync(from)) fs.renameSync(from, runFile(meta.id, f.replace('.', `.round-${round}.`)));
    }
    (meta.verifyRounds ??= []).push({ code: v.code, tail: v.tail });
    meta.verifyResult = undefined;
    writeMeta(meta);
    result = await attempt(meta, backend, target, prompt);
    if (result.stopped || result.spawnError) return result;
    const f = result.timedOut
      ? { kind: 'other' as const, message: `it ran out of time (${meta.timeoutSec}s)` }
      : result.capped
        ? { kind: 'other' as const, message: `the run reached its cost cap (${usd(meta.maxCost!)}) and the worker was stopped` }
        : failureOf(meta, backend, result);
    if (f) {
      // the work before this round stands: a warning, not a failed run (finalize leaves it so)
      if (f.kind === 'rate-limited') recordCooldown(cooldownKey(target, backend), describeTarget(target), f.message);
      meta.verifyRounds.at(-1)!.fixFailed = f.message;
      meta.warnings.push(`fix ${round} after the failed check did not end well (${f.message}); the files hold what it changed before it stopped`);
      return { ...result, timedOut: false, capped: false };
    }
  }
}

/** How the worker's last turn went wrong, as its backend says; undefined when it ended well. */
function failureOf(meta: RunMeta, backend: Backend, res: ProcessResult): Failure | undefined {
  return backend.failure(backend.parse(read(runFile(meta.id, 'events.jsonl'))), read(runFile(meta.id, 'stderr.log')), res.code);
}

function inBudget(target: Target): boolean {
  try {
    return withinBudget([target]).chain.length > 0;
  } catch {
    return false;
  }
}

/** A fix round's prompt: the check, how it failed, and the end of its output (as much as a worker needs to start). */
function fixPrompt(meta: RunMeta, code: number | null): string {
  const lines = read(runFile(meta.id, 'verify.log')).trimEnd().split('\n').slice(-120).join('\n');
  const tail = lines.length > 8000 ? `…${lines.slice(-8000)}` : lines;
  const fence = '`'.repeat(Math.max(3, ...[...tail.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `Pitroom ran the check the primary agent asked for, \`${meta.verify}\`, on your changes, and it failed (exit ${code}). The end of its output:

${fence}
${tail || '(no output)'}
${fence}

Find the cause and fix it, then finish the task. Do not weaken, skip or delete tests or the check itself to make it pass. If the failure is not caused by the task's change, or cannot be fixed within the task, leave it and say why under OPEN ISSUES. Same rules as before; end with the same answer format as before.`;
}

const HINTS: Record<Failure['kind'], string> = {
  'model-unavailable':
    'the model is not available; fix the worker config, pass --worker/--model, or configure fallback workers (see `pitroom doctor`)',
  'rate-limited': 'the model is rate-limited or overloaded; configure fallback workers to fail over automatically',
  auth: "authentication or billing problem with the worker's provider",
  other: '',
};

function finalize(meta: RunMeta, res: ProcessResult): RunMeta {
  const ran = meta.ran ?? meta.worker;
  const backend = getBackend(ran.backend);
  const run = backend.parse(read(runFile(meta.id, 'events.jsonl')));
  // what the worker says about its files is about the project's, not the snapshot's, paths
  if (meta.snapshot?.dir && meta.repoRoot) run.finalText = backToProject(run.finalText, meta.snapshot.dir, meta.repoRoot);
  meta.sessionId = run.sessionId ?? meta.sessionId;
  meta.usage = run.usage;
  const answer = withFixRounds(meta, run.finalText);
  fs.writeFileSync(runFile(meta.id, 'summary.md'), `${answer}\n`);
  if (meta.plan && !meta.reviewOf) {
    // the last round's STATUS line, else the first answer's
    const status = parseStatus(run.finalText);
    meta.taskStatus = status === 'unknown' ? parseStatus(answer) : status;
  }
  if (meta.reviewOf) {
    meta.verdict = parseVerdict(run.finalText);
    if (meta.packageFile) fs.rmSync(meta.packageFile, { force: true });
  }
  for (const w of backend.warnings?.(run, read(runFile(meta.id, 'stderr.log'))) ?? []) {
    if (!meta.warnings.includes(w)) meta.warnings.push(w);
  }
  if (meta.maxCost !== undefined && !res.capped && run.usage.steps && costSoFar(meta, backend, ran) === undefined) {
    meta.warnings.push(`the cost cap (${usd(meta.maxCost)}) could not be checked: ${backend.name} reports no cost and its model has no price ("workerPrices", "priceFeed")`);
  }
  if (res.capped && !meta.error) {
    meta.capped = true;
    const spent = costSoFar(meta, backend, ran);
    meta.error = `stopped at the run's cost cap: ${spent === undefined ? 'its' : `${usd(spent)} of the`} ${usd(meta.maxCost!)} allowed (--max-cost, "maxCost")${meta.mode === 'read' ? '' : '; what it changed until then is in the changes'}`;
  }
  // a fix round that did not end well is a warning (fixUntilVerified): the work before it stands
  if (!res.timedOut && !res.stopped && !meta.error && !meta.verifyRounds?.at(-1)?.fixFailed) {
    const f = backend.failure(run, read(runFile(meta.id, 'stderr.log')), res.code);
    if (f) {
      meta.error = HINTS[f.kind] ? `${f.message} (${HINTS[f.kind]})` : f.message;
      meta.failureKind = f.kind;
    }
  }

  try {
    captureChanges(meta);
  } catch (e) {
    meta.warnings.push(`could not compute changes: ${(e as Error).message}`);
  }
  const autorun = (meta.changes ?? []).map((c) => c.path).filter((p) => RUNS_BY_ITSELF.test(p));
  if (autorun.length) {
    meta.warnings.push(
      `the change touches configuration that runs commands by itself (${autorun.slice(0, 5).join(', ')}${autorun.length > 5 ? ', …' : ''}): check it before ${meta.mode === 'isolate' ? 'applying' : 'keeping'} it`,
    );
  }
  if (meta.mode === 'read' && run.edits.length && !meta.warnings.some((w) => w.startsWith('READ-ONLY VIOLATION'))) {
    meta.warnings.push(`READ-ONLY VIOLATION: worker modified ${[...new Set(run.edits)].join(', ')}`);
  }
  if (meta.sessionId && backend.resolveModel) meta.resolvedModel = backend.resolveModel(meta.sessionId);
  meta.resolvedModel ??= run.model ?? ran.model;
  const refs = extractRefs(answer);
  if (refs.length) {
    meta.refs = verifyRefs(refs, [meta.cwd, meta.repoRoot ?? '', meta.dir]);
    if (meta.refs.invalid.length) {
      meta.warnings.push(`${meta.refs.invalid.length} of ${meta.refs.total} file references in the answer did not check out`);
    }
  }

  // the cache key says where the worker was expected to read: a run that read elsewhere is not found under it
  if (meta.cache?.where && meta.cache.where !== (meta.snapshot?.dir ? 'snapshot' : 'project')) meta.cache = undefined;
  meta.state = res.timedOut ? 'timeout' : res.stopped ? 'stopped' : meta.error ? 'failed' : 'done';
  if (meta.auditOf && meta.state === 'done') {
    const found = parseAudit(run.finalText);
    meta.auditVerdict = found.verdict;
    meta.auditDisputed = found.disputed;
  }
  if (meta.state === 'done' && !answer) meta.warnings.push('worker finished without a written answer');
  // fixUntilVerified already checked what is in the files when no round came after its check
  if (meta.state === 'done' && meta.verify && !meta.verifyResult) meta.verifyResult = runVerify(meta);
  meta.endedAt = new Date().toISOString();

  // A CLI that reports no cost (Codex, Gemini): estimate it from the prices the user gave, so the savings are not
  // computed as if the worker had been free. Only when they gave one; otherwise it stays unknown ("n/a").
  if (meta.usage && meta.usage.cost === undefined) {
    const price = workerPrice(ran.backend, meta.resolvedModel ?? run.model, ran.model);
    if (price) {
      meta.usage.costEstimate = costAt(meta.usage, price);
      meta.usage.costSource = price.source ?? 'config';
    }
  }
  // the workers a limit stopped part way cost too
  if (meta.priorUsage && meta.usage) meta.usage = addUsage(meta.priorUsage, meta.usage);
  meta.returnedTokens = estimateTokens(formatReport(meta, answer));
  // An audit is overhead, not a delegation that saved anything.
  meta.savedUsd = meta.auditOf ? 0 : savedUsd(meta.usage, meta.returnedTokens);
  writeMeta(meta);
  if (meta.mode === 'write' && meta.repoRoot) releaseWriteLock(meta.repoRoot, meta.id);
  record(meta);
  if (meta.auditOf) settleAudit(meta);
  notifyEnded(meta);
  refreshInBackground(); // the price catalog, when the feed is on and it is due: in a process of its own
  return meta;
}

/** The answer of a run whose failed check went back to the worker: the first answer says what was done, each fix what it fixed. */
function withFixRounds(meta: RunMeta, last: string): string {
  const rounds = meta.verifyRounds ?? [];
  if (!rounds.length) return last;
  const parts = [read(runFile(meta.id, 'summary.round-1.md')).trim() || '(no written answer)'];
  rounds.forEach((r, i) => {
    const text = i + 1 < rounds.length ? read(runFile(meta.id, `summary.round-${i + 2}.md`)) : last;
    parts.push(`── fix ${i + 1}, after the check failed (exit ${r.code}):`, text.trim() || '(no written answer)');
  });
  return parts.join('\n\n');
}

/**
 * Files an agent or an editor runs commands from on its own: hooks (Cursor, Claude Code, Gemini CLI), MCP servers,
 * editor tasks, git hooks kept in the tree. A worker's shell can write them whatever its CLI's file rules say, so a
 * change that touches one is named in its report.
 */
const RUNS_BY_ITSELF = /(^|\/)(\.cursor\/(.*\/)?(hooks|mcp|cli)\.json|\.(cursor|claude)\/hooks\/.*|\.claude\/settings(\.local)?\.json|\.gemini\/settings\.json|\.mcp\.json|\.vscode\/(tasks|settings)\.json|\.(husky|githooks)\/.*|lefthook(-local)?\.ya?ml|\.pre-commit-config\.ya?ml)$/;

function captureChanges(meta: RunMeta): void {
  const root = meta.repoRoot;
  if (!root || !meta.baseTree || meta.mode === 'read') return;
  const target = meta.mode === 'isolate' ? meta.worktree! : root;
  meta.afterTree = snapshotTree(target, meta.mode === 'isolate' ? meta.link : []);
  // An isolated copy holds the new objects itself (and sees the user's through alternates).
  const d = diffTrees(target, meta.baseTree, meta.afterTree);
  meta.changes = d.changes;
  meta.stats = d.stats;
  fs.writeFileSync(runFile(meta.id, 'changes.patch'), d.patch);
}

/**
 * The PATH a verify command runs with: the one Pitroom got, then the directory of the Node running Pitroom (npm and
 * npx sit next to it) and the usual install places. An app that starts Pitroom (an MCP client, a GUI) often passes a
 * bare PATH, and `npm test` would then be "command not found". Added at the end, so the user's own choice still wins.
 */
function verifyPath(): string {
  const extra = [path.dirname(process.execPath), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'];
  const parts = (process.env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const d of process.platform === 'win32' ? [path.dirname(process.execPath)] : extra) if (!parts.includes(d)) parts.push(d);
  return parts.join(path.delimiter);
}

function runVerify(meta: RunMeta): NonNullable<RunMeta['verifyResult']> {
  const r = spawnSync(meta.verify!, {
    cwd: meta.cwd,
    shell: true,
    encoding: 'utf8',
    timeout: 15 * 60_000,
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, PATH: verifyPath(), PWD: meta.cwd, PITROOM_ACTIVE: '1' },
  });
  const output = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  fs.writeFileSync(runFile(meta.id, 'verify.log'), output);
  // cmd.exe has no exit 127: it exits 1 and says the command "is not recognized"
  const notFound = process.platform === 'win32' && r.status === 1 && /is not recognized as an internal or external command/.test(output);
  return { ok: r.status === 0, code: notFound ? 127 : r.status, tail: output.trimEnd().split('\n').slice(-25).join('\n') };
}

/**
 * Lands an isolated run's patch. A patch that deletes files is refused unless the user said yes
 * (`allowDelete`): a worker may decide a file should go, your tree loses files only when the primary agent (or you) allows it.
 */
export function applyRun(meta: RunMeta, allowDelete = false): string {
  if (meta.mode !== 'isolate') throw new UserError(`run ${meta.id} edited your tree directly (${meta.mode}); nothing to apply`);
  if (meta.applied) throw new UserError(`run ${meta.id} was already applied`);
  if (!meta.changes?.length) throw new UserError(`run ${meta.id} has no changes`);
  const deleted = meta.changes.filter((c) => c.status === 'D').map((c) => c.path);
  if (deleted.length && !allowDelete) {
    const list = deleted.slice(0, 10).map((f) => `  ${f}`).join('\n') + (deleted.length > 10 ? `\n  … ${deleted.length - 10} more` : '');
    throw new DeletionRefused(
      `run ${meta.id} deletes ${deleted.length} file${deleted.length === 1 ? '' : 's'}; nothing was applied:\n${list}\nCheck that the deletion is what the user asked for: if so apply with --allow-delete, otherwise ask the user or discard the run.`,
      deleted,
    );
  }
  const res = applyPatch(meta.repoRoot!, runFile(meta.id, 'changes.patch'), false);
  if (!res.ok) throw new UserError(`patch does not apply cleanly (your tree changed since the snapshot):\n${res.message}`, 1);
  meta.applied = true;
  cleanupWorktree(meta);
  writeMeta(meta);
  return `applied ${meta.changes.length} file(s) from ${meta.id} to ${meta.repoRoot}`;
}

export function revertRun(meta: RunMeta): string {
  if (meta.mode !== 'write') throw new UserError(`only --write runs can be reverted (this is ${meta.mode})`);
  if (meta.reverted) throw new UserError(`run ${meta.id} was already reverted`);
  if (!meta.changes?.length) throw new UserError(`run ${meta.id} has no changes`);
  const res = applyPatch(meta.repoRoot!, runFile(meta.id, 'changes.patch'), true);
  if (!res.ok) throw new UserError(`cannot revert cleanly (files changed after the run):\n${res.message}`, 1);
  meta.reverted = true;
  writeMeta(meta);
  return `reverted ${meta.changes.length} file(s) changed by ${meta.id}`;
}

/** Asks an active run's process to stop. The run's record, or undefined when it is not active. */
export function stopRun(id: string): RunMeta | undefined {
  const meta = freshMeta(id);
  if (!isActive(meta.state) || !isAlive(meta.pid)) return undefined;
  // Said first: a process that is still starting up has no handler yet and dies on the signal, and then it is
  // "stopped", not "exited unexpectedly".
  requestStop(meta.id);
  meta.stopRequested = true;
  writeMeta(meta);
  process.kill(meta.pid!, 'SIGTERM');
  return meta;
}

export function discardRun(meta: RunMeta): string {
  if (meta.mode !== 'isolate') throw new UserError('only --isolate runs have an isolated copy to discard');
  cleanupWorktree(meta);
  meta.discarded = true;
  writeMeta(meta);
  return `discarded the isolated copy of ${meta.id}; the patch stays in ${runFile(meta.id, 'changes.patch')}`;
}

function cleanupWorktree(meta: RunMeta): void {
  if (meta.worktree && fs.existsSync(meta.worktree)) removeIsolatedCopy(meta.worktree, worktreesDir());
}
