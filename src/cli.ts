import fs from 'node:fs';
import { backendIds } from './backends/index.js';
import { parse, exitCodeFor, flag, has } from './cli/args.js';
import { serveMcp } from './cli/mcp.js';
import { DEFAULT_PORT, serveMcpHttp } from './cli/mcp-http.js';
import * as cmd from './cli/commands.js';
import { doctor } from './core/doctor.js';
import { UserError } from './core/errors.js';
import { VERSION, execute } from './core/run.js';
import { archivedId, archivedRun, recordRun } from './core/history.js';
import { readMeta, useArchive } from './core/store.js';

// Finished runs go to the history; a run whose directory was cleaned is still found there.
useArchive({ onFinished: recordRun, meta: (id) => archivedRun(id)?.meta, id: archivedId });

const HELP = `pitroom ${VERSION} — a free pit crew for your expensive coding agent.
Delegates bounded tasks to a worker agent CLI (${backendIds().join(', ')}), using the
worker's own default model, and returns a compact answer, exact changes and a receipt.

Usage
  pitroom [run] [options] "task"        run a worker (task: argument, "-" for stdin, or --task-file)
  pitroom crew [options] -g NAME "task 1" "task 2" …
                                        start several workers in background as one group
  pitroom crew [options] --over src/a,src/b "task about {scope}"
                                        one task per part of the project, each worker kept to its part
                                        (a pattern such as "src/*/" makes one part per folder)
  pitroom review [run | --range A..B [--plan PLAN]] [--tier T | -W T] [--bg]
                                        read-only review of a run's change (a follow-up: only its
                                        fix round) or of a commit range; by default on another worker
  pitroom audit RUN [-W worker]         another worker re-checks a read run's answer (AGREE / PARTIAL / DISAGREE);
                                        "audit" in the config (0 to 1) does it for a share of read runs
  pitroom eval QUESTIONS.json [-W worker]… [--json]
                                        your questions with known answers, put to each worker and scored
                                        (definition: path:line, count: the number, set: F1 of the paths)
  pitroom plan status PLAN [--json]     a plan's progress: runs, STATUS, review, fix rounds, applied
  pitroom plan note PLAN "Task N: …"    record a completion, deferred finding or ruling (outside the repo)
  pitroom map [-d DIR] [--task TEXT] [--tokens N] [--fresh]
                                        the project map a run's prompt gets with --map (config "repoMap",
                                        "repoMapTokens"): detailed where the task is, within the budget
  pitroom status [run | -g NAME]        state / live progress (default: latest run)
  pitroom wait [run… | -g NAME] [--any] [--brief] [--timeout 540]
                                        block until all (or any) are done, then print reports
  pitroom watch [run… | -g NAME] [--json | --brief] [--interval 2]
                                        --brief: one card line per start and end (made for Claude Code's Monitor tool)
  pitroom history [TEXT] [--model M] [--state S] [--since 30d] [--limit N] [--json]
                                        every finished run, searchable (SQLite); "history stats" per worker and model,
                                        "history import" takes in runs from before the history existed
  pitroom dash [--detach] [--port N] [--open] [--stop]
                                        a live page of the runs on 127.0.0.1 (read-only): open it in any browser
                                        or an agent app's browser pane; --detach runs it in the background
                                        live table (TTY) or one JSON line per change, until done
  pitroom show [run] [--patch|--events|--full|--json]
  pitroom ls [--running] [-g NAME]      recent runs
  pitroom apply [run | -g NAME] [--allow-delete]
                                        apply --isolate patch(es) to your tree (checked first); a patch
                                        that deletes files is refused unless --allow-delete
  pitroom discard [run]                 drop an --isolate run's copy (the patch is kept)
  pitroom revert [run]                  undo the changes of a --write run (checked first)
  pitroom stop [run | -g NAME]          stop running or queued workers
  pitroom savings [--since 7d|30d|all] [--models] [--card file.svg] [--badge]
  pitroom models [worker] [--all] [--json]
                                        models each worker offers, with effort levels, your costs and usage
  pitroom statusline [--then CMD]       status-bar line: running workers, savings this week (after CMD's)
  pitroom hook-card                     PostToolUse hook: a card after each Bash \`pitroom\` command
  pitroom hook-start                    SessionStart hook: introduces Pitroom to the agent (Codex; Claude Code uses its plugin)
  pitroom hook-stop                     Stop hook (Claude Code): runs of the session still going, changes not applied, once
  pitroom prices [WORKER…] [--refresh] [--json]   the price catalog (config "priceFeed"), the primary's price and the price each worker in use (or named) gets
  pitroom cooldown [--clear]            models that said "rate limited" and are skipped for a while (a quota used up);
                                        --clear tries them again
  pitroom mcp [-d DIR] [--http [--port N]]
                                        serve Pitroom as MCP tools on stdio (Cursor, Claude Desktop, Gemini CLI, …),
                                        or with --http at http://127.0.0.1:7117/mcp (bearer token, local only)
  pitroom doctor [--probe]              check workers, models, permissions, skills
  pitroom config                        effective settings, where each comes from, config file path
  pitroom init [--model ID] [--fallback A,B] [--yes] [--force]
                                        propose a starter config from the worker CLIs and models you have;
                                        writes it only with --yes (models are suggested, never chosen for you)
  pitroom install [--copy] [--force]    link the skills into ~/.agents/skills + ~/.claude/skills,
                                        and the CLI into ~/.local/bin
  pitroom install --mcp [--client A,B] [--no-skills] [--dry-run]
                                        also register "pitroom mcp" in the MCP clients found (Claude Code, Codex,
                                        Gemini CLI, Cursor, Claude Desktop); --dry-run only says what it would do
  pitroom uninstall                     remove what install linked (and the MCP registrations)
  pitroom clean [--days 14] [--yes]

Run options
  -r, --read            read-only research / review (default)
  -w, --write           edit your working tree; changes are snapshotted and revertible
  -i, --isolate         edit an isolated copy of your current state; you apply the patch
  -d, --dir PATH        project directory (default: cwd)
  -f, --file PATH       attach a file (repeatable)
  -W, --worker T        worker target "backend[:model]" (default: config "worker", else opencode)
  -m, --model M         model for that worker (default: the worker CLI's own default)
      --tier NAME       a worker from the config's "tiers" (e.g. cheap, standard, capable); -W wins
      --in-place        a read run reads the directory itself, not a clean snapshot (default: a snapshot without secret-looking
                        files when the directory has any; config "readIn": auto | snapshot | project)
      --audit           have another worker re-check this read run's answer; --no-audit skips it (default: the config's "audit")
      --fresh           ask a worker even when the same read question was answered on the same code (config "cacheDays", default 7)
      --effort LEVEL    reasoning effort for the worker: low, medium, high, xhigh, … (model#level)
      --plan PLAN       with --step N: implement Task N of a plan (-i or -w); the task text is your notes
      --step N          the plan task for --plan
  -t, --timeout DUR     e.g. 900, 20m, 1h (default 30m, or PITROOM_TIMEOUT)
      --verify CMD      run CMD after the worker (in the isolated copy for --isolate)
      --verify-fix N    when CMD fails on a change, send its output back to the worker N times to fix it
                        (0 to 3; default: config "verifyFix", 1)
      --max-cost USD    stop the worker when the run has cost this much (reported or estimated; config "maxCost")
      --map             put a map of the project (files by folder, the names each declares) in the prompt;
                        --no-map leaves it out (default: config "repoMap", off)
      --race N          -i: N workers (the worker and its fallbacks in turn, or -W each time) make the same change
                        side by side; when all end, the best one wins and the others' copies go (2 to 5)
      --link a,b        isolate: symlink ignored dirs (e.g. node_modules) into the copy
  -c, --continue RUN    follow up in the same worker session (and the same isolated copy)
      --bg              start in background, print the run id, return immediately
  -g, --group NAME      tag the run as part of a group (crew, wait, watch, apply by group)
      --web             let the worker use webfetch/websearch (off by default)
      --no-fallback     do not fail over to fallback workers on model/provider errors
      --json            print the run record as JSON
      --task-file PATH  read the task from a file (crew: tasks separated by --- lines)
      --allow-non-git   allow --write outside a git repository (no tracking/revert)

Parallel: at most maxParallel workers (default 20, up to 30; PITROOM_MAX_PARALLEL) run at once; others queue.
          One --write run per repository; use --isolate for parallel changes.
Exit codes: 0 ok · 1 worker failed · 2 usage · 3 refused/setup · 4 timeout
            5 read-only violation · 6 verify failed · 75 still running (wait again)
Workers: ${backendIds().join(', ')} (targets: "opencode", "opencode:provider/model", or a bare model)
Env: PITROOM_WORKER, PITROOM_MODEL, PITROOM_FALLBACK="t1,t2", PITROOM_TIMEOUT, PITROOM_MAX_PARALLEL,
     PITROOM_PRIMARY=sonnet|opus|haiku|gpt-5, PITROOM_PRICE="in,out", PITROOM_HOME, PITROOM_CONFIG, PITROOM_CACHE_DAYS,
     PITROOM_NOTIFY, PITROOM_NOTIFY_COMMAND, PITROOM_NOTIFY_AFTER, PITROOM_MCP_DASH, PITROOM_PRICE_FEED, PITROOM_PRICE_FEED_URL,
     PITROOM_PRICE_FEED_HOURS, PITROOM_AUDIT, PITROOM_AUDIT_FIX, PITROOM_AUDIT_FOCUS, PITROOM_BUDGET_DAILY, PITROOM_RANK_WORKERS,
     PITROOM_VERIFY_FIX, PITROOM_MAX_COST, PITROOM_REPO_MAP, PITROOM_REPO_MAP_TOKENS, PITROOM_<WORKER>_BIN
Config: ~/.config/pitroom/config.json (worker, fallback, models, tiers, timeout, primary, price, link, web, maxParallel, audit, readIn, cacheDays,
        countRateLimits, mcpDash, notify, notifyCommand, notifyAfter, workerPrices, priceFeed, priceFeedUrl, priceFeedHours,
        auditFix, auditFocus, budgetDaily, rankWorkers, verifyFix, maxCost, repoMap, repoMapTokens, mcpSkills)`;

type Command = (p: ReturnType<typeof parse>) => number | Promise<number>;

const COMMANDS: Record<string, Command> = {
  run: cmd.cmdRun,
  crew: cmd.cmdCrew,
  review: cmd.cmdReview,
  audit: cmd.cmdAudit,
  eval: cmd.cmdEval,
  cooldown: cmd.cmdCooldown,
  prices: cmd.cmdPrices,
  mcp: (p) => {
    const port = flag(p, 'port');
    if (port !== undefined && !has(p, 'http')) throw new UserError('--port goes with --http (on stdio there is no port)');
    if (port !== undefined && !(/^\d+$/.test(port) && Number(port) <= 65535)) throw new UserError('--port takes a number from 0 to 65535 (0 picks a free one)');
    const dir = flag(p, 'dir');
    if (dir !== undefined) {
      if (!fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory()) throw new UserError(`-d ${dir}: no such directory`);
      // the tools run the CLI in this directory, so it is the project a run works on unless a call names another
      process.chdir(dir);
      process.env.PWD = process.cwd();
    }
    return has(p, 'http') ? serveMcpHttp({ port: port === undefined ? DEFAULT_PORT : Number(port) }) : serveMcp();
  },
  plan: cmd.cmdPlan,
  map: cmd.cmdMap,
  status: cmd.cmdStatus,
  wait: cmd.cmdWait,
  watch: cmd.cmdWatch,
  dash: cmd.cmdDash,
  history: cmd.cmdHistory,
  show: cmd.cmdShow,
  ls: cmd.cmdLs,
  list: cmd.cmdLs,
  apply: cmd.cmdApply,
  revert: cmd.cmdRevert,
  discard: cmd.cmdDiscard,
  stop: cmd.cmdStop,
  savings: cmd.cmdSavings,
  models: cmd.cmdModels,
  statusline: cmd.cmdStatusline,
  'hook-card': cmd.cmdHookCard,
  'hook-start': cmd.cmdHookStart,
  'hook-stop': cmd.cmdHookStop,
  doctor: (p) => doctor(has(p, 'probe')),
  config: cmd.cmdConfig,
  init: cmd.cmdInit,
  install: cmd.cmdInstall,
  uninstall: cmd.cmdUninstall,
  clean: cmd.cmdClean,
  // internal: the detached process behind --bg
  __exec: async (p) => exitCodeFor(await execute(readMeta(p.positional[0]!))),
};

async function main(argv: string[]): Promise<number> {
  let [name, ...rest] = argv;
  if (name === undefined) name = 'help';
  else if (name !== 'help' && name !== 'version' && !COMMANDS[name]) {
    rest = argv; // a bare task: `pitroom "find where X is handled"`
    name = 'run';
  }
  const p = parse(rest);
  if (has(p, 'help') || name === 'help') return console.log(HELP), 0;
  if (has(p, 'version') || name === 'version') return console.log(VERSION), 0;
  return COMMANDS[name]!(p);
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e) => {
    if (e instanceof UserError) {
      console.error(`pitroom: ${e.message}`);
      process.exit(e.code);
    }
    console.error(`pitroom: ${(e as Error).stack ?? e}`);
    process.exit(1);
  },
);
