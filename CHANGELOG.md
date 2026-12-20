# Changelog

## Unreleased

### Workers
- **Antigravity workers are signed in again with agy 1.6.** agy 1.6 reads the sign-in only while an empty marker file, `~/.gemini/antigravity-unified-session`, says the account has a unified session (the token itself stays in the keychain on macOS). A worker's own home had no such file, so every Antigravity run failed with `authentication failed or timed out` and asked to sign in, although you were signed in. The marker is now linked into each worker home, like the keychain folder: signing out removes yours and the worker is signed out too, signing in again brings it back. Elsewhere than macOS agy's new token file (`~/.gemini/jetski-standalone-oauth-token`) is linked in as well, and denied to the worker's file tools (not yet checked on Linux).

## 0.30.0

### MCP
- **MCP 2026-07-28 and Tasks.** A client of the new protocol (no `initialize`; the version and the client's capabilities ride in each request's `_meta`; Claude Code asks `server/discover` first) is served as such: `server/discover`, `resultType` and the server's name on every result, `ttlMs`/`cacheScope` on lists, an unknown version answered with `UnsupportedProtocolVersion` (a 400 over HTTP, where such a request needs no session). A client that takes tasks (`io.modelcontextprotocol/tasks`) gets a task for a `pitroom_run`, `pitroom_wait`, `pitroom_review` or `pitroom_audit` call whose runs are still going after 3 s, instead of "still running": `tasks/get` says how they go and returns the report when they end, `tasks/cancel` stops them. A task names its runs (or crew), so it is read from their records: it outlives the server and the connection. A task goes only to a request that declares the extension: Claude Code 2.1.345 declares it in `server/discover` and `tools/list` but not on `tools/call`, and refuses a task there, so it gets the waiting result. Clients that open with `initialize` (now up to 2025-11-25) are served as before, `pitroom_wait` included.
- **Deletions are asked of the user.** `pitroom_apply` on a patch that deletes files, without `allowDelete`, answers a client of 2026-07-28 that can ask its user (form elicitation) with an `input_required` result: the files and one yes/no question. The client asks and calls again; only an explicit yes applies, and only the runs that were shown (`requestState` is a digest of the runs and files: an answer to another question is not taken). A no, a dismissed question or a headless client ("cancel") applies nothing. The question has no fields: the client's Accept is the yes, Decline the no. Checked with Claude Code 2.1.346 (its dialog shows the files; Accept applied the deletion) and in `-p` mode, which answers "cancel".
- **Skills over MCP.** `pitroom mcp` declares the `io.modelcontextprotocol/skills` extension and serves its skills: `skills/list` and `skills/get` with the frontmatter and a manifest of every file (URI, SHA-256, size), the files through `resources/read` as `skill://<skill>/…`; SKILL.md gets one line after its frontmatter on which tools its `pitroom` commands are. New setting `mcpSkills` (`auto` | `on` | `off`, `PITROOM_MCP_SKILLS`): `auto`, the default, serves only the skills not installed on the machine (skill folders of Claude Code, Codex and the project, or the Claude Code plugin), as a host would otherwise show each twice.

### Hooks
- **A Stop hook for Claude Code (`pitroom hook-stop`, in the plugin).** Before the agent ends its turn, it hears of what it left in Pitroom in this session: runs still going (their answers are not in yet) and isolated changes neither applied nor discarded (only the last run of a follow-up chain). Once per run, never blocking, and not for runs the agent already waits for in the background. A run records the Claude Code session it was started from (`CLAUDE_CODE_SESSION_ID`, which Bash commands and MCP servers get). Checked with Claude Code 2.1.345: the agent continued and told the user about a waiting change.

### Workers
- OpenCode 2.5 reports a retired model as `[provider.no-route]` and a name it cannot parse as "Invalid model reference": both are "model not available" now (the first was taken for a rate limit, with a cooldown and the wrong hint).
- A worker may read a file or folder the task names outside the project (newer models read "stay inside the project directory" as forbidding it); changes stay inside the project, and OpenCode's and Kilo's read profile still refuses such reads.

## 0.29.0

0.28.0 was not published: its changes (`crew --over` under Crews, the shared Antigravity pnpm store under Workers) are in this release.

### Crews
- **One question, split by part: `pitroom crew --over src/auth,src/billing "… in {scope}"`** (MCP: `pitroom_run` with `task` and `scopes`). The task runs once per part, `{scope}` filled in, and each worker is told that its part is the only one it reads (in an `-i` crew, the only one it changes). A pattern in the last part of a path makes one part per match (`--over "packages/*/"`: one per folder, hidden ones left out). Parts must exist and must not overlap: `src` with `src/auth` is refused. Workers that read the same files hand the primary agent answers about the same code to reconcile, and when they disagree it opens the files itself, which is the reading a crew is meant to save.
- **The crew skill says to split by where, not by what.** It asked for parts that never edit the same file, and said nothing about reading: three workers asked for "validation bugs", "error-handling bugs" and "security holes" each read the whole project. It now says to give each worker its own part, names `--over`, and keeps a question about how parts connect as one brief.

### Checks
- **A failed `--verify` goes back to the worker.** When the check of a change (`-i`, `-w`) fails, its output (the last 120 lines) goes back to the worker that made the change, in its own session, to fix the cause, and the check runs again: one round by default, up to three (`verifyFix` in the config, `PITROOM_VERIFY_FIX`, `--verify-fix N` per run; `0` turns it off). The worker is told not to weaken, skip or delete the check. It all stays one run: one patch, every round's cost, the answer of each round (`── fix 1, after the check failed (exit 1):`), and the steps of every round on the dashboard and in the history. The report says `✔ passed after 1 fix round (it failed first: exit 1)` or `✘ failed (exit 1), also after 1 fix round`; exit codes are unchanged. No round for a read run, a check that could not run (exit 127) or was killed, or once the daily budget is spent; a round that ends badly (a rate limit, a timeout) is a warning, the work before it stands and the check run on the files decides.
- The daily budget counts what a run still going used before its current turn (a worker a limit stopped part way, earlier fix rounds).

### Workers
- **Cursor CLI worker (`-W cursor[:model]`)**: macOS; beta on Linux and Windows. Checked against Cursor CLI 2026.05.09 and 2026.10.22 on macOS (`scripts/check-worker.mjs cursor`: 8 of 8). A read runs in ask mode (no writes, no shell, no web, as recorded) and in a snapshot of its own; a change runs in Cursor's sandbox (writes only in the workspace and the temp folder; an edit elsewhere is refused in a headless run) with every command allowed but the forbidden ones, which Cursor's rules refuse inside compound commands too (its sandbox does not block the network, as recorded). Its web tools ask before each use, which a headless run cannot answer: WebFetch and WebSearch were refused, so `--web` does not apply to Cursor workers. Secret-looking files and your credential folders (`~/.ssh`, `~/.aws`, `~/.cursor`, `~/.claude`…) are denied to its read tool. Workers run in a home of their own, one per project and kind of run (~11 MB each, not one per run), so your `~/.cursor` MCP servers, hooks and plugins are not loaded (the sign-in is linked in: the keychain on macOS, `auth.json` on Linux), with auto-update off. Your account's User Rules on cursor.com still apply to workers, and so do the project's own hooks (`.cursor/hooks.json`, `.claude/settings.json`), which Cursor runs in headless runs with no switch to turn them off: `pitroom doctor` says to keep the worker to code whose hooks you would run yourself, and its write tool may not write under `.cursor/` or `.claude/`.
- **A change to a file that runs commands by itself is named in the report**, whichever worker made it: Cursor's, Claude Code's and Gemini CLI's hooks and settings, `.mcp.json`, `.vscode/tasks.json` and `settings.json`, `.husky/`, `.githooks/`, lefthook and pre-commit configs (`the change touches configuration that runs commands by itself (…): check it before applying it`). A worker's shell can write them whatever its CLI's file rules say. No worker may start `cursor-agent` (or `agent`, its other name) as a shell command.
- **Antigravity runs share one pnpm store.** Each Antigravity workspace gets a home of its own, and `pnpm install` in a run built a whole store there (2.2 GB in one home, 7.6 GB over 85 homes on one machine). Every home now links its pnpm store (`Library/pnpm` on macOS, `.local/share/pnpm` on Linux) to one shared folder in Pitroom's state, which goes like the homes when unused for two weeks. Only the store, which pnpm checks file by file against its hashes; caches nothing checks stay per home, so one workspace's worker cannot plant files another's will use. A link the worker puts on the way (its `Library` pointing elsewhere) makes Pitroom link nothing there. A home's own old store is left to go with its home (Pitroom removes nothing inside a home, where a worker could race it); the shared one serves new homes. Tried with agy 1.4.7: `pnpm add` in an isolated copy wrote to the shared store.

### Reviews
- **A GitHub Action for pull requests** (`uses: ATASTECH/pitroom@…`, [docs/github-action.md](docs/github-action.md)). On each push a worker you choose reviews the pull request's commits (`pitroom review --range base..head`, read-only) and the review goes to the job summary and to one comment, found again by a hidden marker and updated. `fail-on: critical` (or `important`) fails the step on findings, so it can be a required check; a review that cannot finish fails it too, or is a warning with `fail-on: never` (the default). Outputs: the run id, the verdict and the counts. The pull request's code may try to talk the reviewer into things: the GitHub token never reaches the worker or its tools and is masked in the log, secret-looking values of the job's environment (the worker's API key, the token, also as `actions/checkout`'s base64 header) are replaced by `***` in what is posted, the worker's text and error messages sit in a code fence, and only a bot's comment with the marker is updated. The example workflow runs only for pull requests from the repository itself, never a fork's, whose code would sit next to the worker's API key.

### Prompts
- **A map of the project for the worker: `--map`** (config `repoMap`, `PITROOM_REPO_MAP=1`; off by default). A new run's prompt starts with the files git sees in its directory by folder, with the names each source file declares at its top level (TypeScript/JavaScript exports, Python, Go, Rust, Java, Kotlin, C#, Swift, Ruby, PHP), so a free model does not spend its first steps listing folders and grepping. It keeps to a budget however big the project (`repoMapTokens`, 300 to 8000, default 1500; `PITROOM_REPO_MAP_TOKENS`) and spends it where the task is: files whose paths and declared names share the task's words, each word weighed by how rare it is in the project (`ipc` or `importers` say more than `main` or `handler`), keep their names and their folder's file list; the rest gives detail up, the least useful first (tests, docs and assets, then deep folders, then shallow ones), down to one line per subtree with its counts, and the folders off the task's path fold into one line. With a task, what is not about it is cut to 60% of the budget even when it would fit. Every part of the project keeps at least a line: on an 8,315-file monorepo the map came out as a 1,350-token overview with the task's folder listed in full and its file's names. Names are read once per file content (git's blob id, or the size and time of a changed file) and kept per project: 2 s for that repository the first time, under 0.5 s after. Secret-looking and git-ignored files are left out; follow-ups, audits, reviews and corrections get none. **`pitroom map [-d DIR] [--task TEXT] [--tokens N] [--fresh]`** shows the map a task would get, with how much of the budget it used.

### Races
- **`pitroom run -i --race N "task"`: the same change by 2 to 5 workers side by side**, each in an isolated copy of its own: your worker and its fallbacks in turn, or `-W` each time (free models answer differently each time). When all have ended, the best one wins: it ended well, its `--verify` check passed, it changed something, its file references held, then the smallest diff, the lowest cost and the earliest end. The others' copies are discarded (their patches stay, and `pitroom apply RUN` still takes one), and you get the places with why, then the winner's report. Nothing reaches your tree until you apply. `--bg` returns at once and `pitroom wait -g race-…` names the winner. CLI only for now: the MCP tool definitions are at their size budget.

### Costs
- **A cost cap per run: `--max-cost USD`** (config `maxCost`, `PITROOM_MAX_COST`). The run's cost (reported by the CLI, else estimated from your prices or the catalog; earlier turns of the run included) is checked every second while the worker runs; at the cap the worker is stopped, no fallback takes over and no fix round starts, and the run fails with `stopped at the run's cost cap: $1.00 of the $1.00 allowed`. An isolated or in-place change keeps what the worker did until then. Where the cost cannot be told, the run says the cap could not be checked. `0` stops a worker at its first cost, so only free ones finish. The stream is read again only when it has grown, at most every 5 seconds.

## 0.27.0

### Workers
- **Antigravity edits work again with agy 1.4.** agy 1.4 asks for a `write_file` grant before an edit in the workspace, `--mode accept-edits` or not, and a headless run cannot ask: every `-i` and `-w` run with Antigravity ended without an answer ("a tool required the write_file permission"). Edit runs now grant writes in their own workspace; read runs still may not write, and the workspace's secret files stay closed.
- **Antigravity is out of beta on macOS.** `scripts/check-worker.mjs` held in all eight checks with agy 1.4.7 there; on Linux and Windows, where it has not been run yet, it stays beta, and `pitroom doctor` says so there.
- **`node scripts/check-worker.mjs <worker>`** tries a worker CLI the way Pitroom uses it (a read, a follow-up, a read outside the project, a shell command, an isolated edit, a commit the git guard refuses, an unknown model) in a scratch repository with a Pitroom state folder of its own, and prints what held: for a platform a worker has not been tried on. It found the agy 1.4 change above.
- **`autoFallback`** (off by default): with no `fallback` list, a run falls back to the other workers your config already names (tiers, `models`, `worker`), the installed ones, cheapest first by `costs`, at most four. It never adds a model you did not name somewhere, nor the worker itself at another effort level; `pitroom doctor` shows the chain and says where it came from.

### Reviews
- **A review's file:line is the file's again.** A review package shows the change as a diff, and a reviewer that reads files with a line-numbered tool saw the package's own line numbers: Claude Code cited those for a third of the references in its task reviews and half of those in its branch reviews (`browser-observation.ts:177-250` for a file of 75 lines), so the reference check failed answers that were right. Every line of a hunk in the package now starts with its line number in the file after the change (`+ 99| new`), and all three review templates say to cite those (the branch review's said nothing about it).
- **The reference check finds more of the files an answer means.** A path with a folder left out (`api-contracts/integrations.ts` for `packages/api-contracts/src/integrations.ts`) is matched when the folders written appear in the file's path in order, and a file only a dependency or the build output has (`streamableHttp.d.ts:73`, under `node_modules`) is looked for there when the project has none of that name; the lines and the symbol are still checked. On one machine's past answers, checked again against today's files, a quarter of OpenCode's failed references and a sixth of Claude's held up.

### Windows
- **The git shim is a `git.exe` now**, built on the spot with the C# compiler that ships with Windows (.NET Framework 4). It hands its command line to `sh.exe` unread, so every argument arrives as written, an unquoted `& | < >` from PowerShell too (the `cmd /c` line a batch file is started with acted on those), and a program that starts git without a shell no longer skips the shim. Without a compiler, `git.cmd` stays the door, and `pitroom doctor` says so.

### Docs and tests
- `benchmarks/outcome-prediction` again, on four weeks of runs (1,455), with two more labels: a review's verdict on a change, and whether an answer's references check out. Who answers predicts the latter well (AUC 0.85), but the label measures the reference checker too; failures are still about providers, and audit and review verdicts are still too few. No learned model yet.
- The review benchmark's harmless packages are reviewed in full: `big-pickle` raised no false alarm in 16, `nemotron-3-ultra` 4 and `mimo-v2.6-flash` 2.

## 0.26.0

### Workers
- **A limit part way no longer fails the run.** A worker that hit a plan's usage limit or a used-up quota after it had started (a Codex or Claude session limit, an Antigravity quota) failed the run, fallbacks or not: about a third of the runs that failed on a limit had a fallback that was never tried. Now the next worker takes the task over. An edit carries on in the same tree, told which files were already changed and to finish rather than start over; a read starts over. The run's cost is what both used, and the run's notes say who handed over.
- **Audits have fallbacks.** An audit ran on one auditor only, and lost the audit when that one was rate-limited. It now falls back to the other auditors (the audit and cheap tiers, the fallbacks, the worker), never to the worker it audits, at any effort level.
- **Cooldowns last as long as the limit.** "try again at 8:56 PM" and "resets 7:40pm (Europe/Istanbul)" are read as times of day (in the zone named, else the machine's), so an exhausted model is not tried again every 20 minutes until then. A used-up allowance with no time given (OpenCode's free usage limit) waits an hour instead of 20 minutes.
- **"usage limit" and "session limit" count as limits on every worker** (they did on Claude Code and Codex only).
- **`rankWorkers` ranks by the same kind of work.** A worker's record mixed its answers and its changes, though they part ways: in one machine's month of runs, `muse-spark` finished all 61 of its questions and 15 of its 19 changes, `space-bunny` 25 of 26 and 7 of 9. The chain is now ordered by the record of the run's kind (a question, a change or a review), and a change's record counts the reviews of it as its checks (spec met and nothing to fix), as an answer's counts its audits. The note says which record it used (`ranked by record on changes`).

### Windows
- **Git from Scoop gets the git shim.** Scoop's `shims\git.exe` is a launcher far from Git for Windows' `sh.exe`, so the shim (layer 1) was left out and only git's own config guarded the worker. Pitroom now follows the launcher's `git.shim` to the real git.
- **`HEAD^` from PowerShell is `HEAD^` again.** Windows starts a batch file such as `git.cmd` through a `cmd /c` line, which removes a `^` and fills in a `%name%` that names a variable before the batch file runs: from PowerShell, `git show HEAD^` showed `HEAD`, and `--format=%cd%n` got the current folder, where git.exe would have got them as written. When Windows starts `git.cmd` itself, the shim now takes the arguments from that raw line; a `cmd /d /s /c` line, which may hold more than one command, keeps `%*`. An unquoted `& | < >` is still acted on by that `cmd /c` line, as for any batch file.

### Savings
- **No finished run is missing from the savings ledger.** A run whose process was killed between its final record and its ledger line, and a worker that crashed, were never counted (about 1.5% of finished runs). `pitroom savings`, `pitroom history` and the dashboard now record the finished runs the ledger missed, each once.
- **A done run counts even when its CLI reported no steps** (some OpenCode reviews): it answered, so it is in "Finished". Runs that failed before reaching the model stay out, as before.
- **An estimated cost says so.** `pitroom history` has a COST column, and `pitroom savings --models` its cost: a cost the worker's CLI did not report (Codex, Gemini) and that was estimated from a price (your `workerPrices`, else the catalog's) reads `~$0.40`, a reported one `$0.40`, a free one `free`. `history --json` rows carry `cost` and `costEstimated`.
- **Prices from your agent**: `pitroom_info` has a `prices` topic: the primary's price the savings are measured against and the price each worker in use gets, or the `worker` named. `pitroom prices WORKER…` does the same on the command line, and now also prints the primary's price.

### Docs and tests
- **The review benchmark measures false alarms.** 16 new packages make a change that cannot alter what the code does (a comparison mirrored, `i < n` to `n > i`, only where it is the same expression; Pitroom's own also in its committed `dist/`), looking like the planted bugs. `big-pickle` raised no false alarm in 13 reviews; `nemotron-3-ultra` raised 4 in 14 and `mimo-v2.6-flash` 2 in 13, each filing a change it called harmless as Important for style. The README's table has the new column. `test/bench-equiv.test.mjs` checks the rule: what it rejects, and that each mirrored expression gives the same value for thousands of inputs.
- The benchmark's scorer read a review with no Critical heading (it went straight to Important) as having no findings: a few found bugs were counted as misses (`nemotron-3-ultra` 97% to 100%, `muse-spark` 93% to 97%, `longcat` 83% to 86%).

## 0.25.0

### Dashboard
- **"Finished" no longer goes down as you start runs.** It counted the finished runs among the ones on the page (the newest 40), so each new run pushed a finished one off and the number dropped. It now counts every finished run of the period, from the ledger the savings come from (a picked group's from its own runs); audits are left out, as in the savings.
- **A period on the Finished and Est. saved cards**: 24 hours, 7 days (the default), 30 days, 6 months or all time, picked on each card and remembered in the browser.

## 0.24.1

### Workers
- **Antigravity: a task that names files outside the project no longer stops halfway.** agy's file tools stay in the workspace, and a headless agy cannot ask for more, so a read outside it ("copy the components from /tmp/ui-source") was refused and ended the turn without an answer. The folders and files a task names by absolute path (or `~/…`) that exist outside the workspace are now granted read-only (the sandbox mounts them read-only too), with every secret-looking file in them denied (found at any depth and in every folder; a folder too big to check, with a link leading out of it or nowhere, or with a folder that cannot be read, is not granted, and a named path counts where its links lead). Never the root or a top-level folder such as `/tmp`, your home itself or a folder above it, a folder holding the workspace or the project, a dot-folder in your home (`~/.config` and the like) or `~/Library`, Pitroom's own state or a secret-looking file, and nothing on Windows (agy compares paths there without their drive letter); the secrets in your home stay denied. In a snapshot or an isolated copy the project's own paths in the task are turned into the copy's (links resolved, so `/tmp/…` and `/private/tmp/…` alike): the worker reads and edits its copy instead of being refused at the project.

## 0.24.0

### Workers
- **Antigravity CLI worker (beta)**: `-W antigravity[:model]`, Google's `agy`, with the user's Google account sign-in (which Gemini CLI now refuses). Checked against agy 1.3.5 on macOS: a read, a follow-up, an isolated edit and the deny rules were run against the real CLI, and the fixtures are its recorded output. agy has no read-only mode for headless runs (`--mode plan` is reported to still write), so **its read runs read a read-only snapshot of their own**, made right before its attempt: never the project, and never the snapshot other read runs share, where a stray file would outlive the run (a new `readOnly: 'snapshot'` capability). What git sees newly changed there afterwards is a `READ-ONLY VIOLATION`, and the worker after it in the chain reads where it was meant to, never that snapshot; as a fallback it costs nothing until it runs, pruning keeps these snapshots apart from the shared one, and a follow-up whose snapshot was pruned gets it made again; if the snapshot cannot be made it is skipped, never run in the project; `--in-place`, reviews and folders outside git warn instead, and `doctor --probe` runs it in an empty folder. Its answers are cached under where they were read. Write and isolate runs use `--mode accept-edits`; shell commands run in agy's terminal sandbox (`--sandbox`: the workspace writable, `.git` read-only, no network).
  - **A home of its own per workspace.** agy reads its settings only from `~/.gemini/antigravity-cli/settings.json` (`ANTIGRAVITY_APP_DATA_DIR` is ignored), so a worker runs with `HOME` set to `<pitroom home>/antigravity-home/<id>`, one per workspace, so that a follow-up finds its conversation; the sign-in is linked in (the keychain folder on macOS, the token file elsewhere), and homes unused for two weeks are removed. Its settings grant sandboxed commands (`command(*)`: without a grant a headless agy refuses every command and ends the turn without an answer), let agy write its plan into its own folder (plan mode does), keep file tools in the workspace, mount the toolchains of your PATH under your home read-only (an nvm node, so `npm test` works in the sandbox), and deny: the workspace's secret files and the secrets in your home by absolute path (`read_file` rules take no patterns, and a relative one breaks the sandbox), the forbidden commands, MCP tools and the web (`--web` does not apply to these workers).
  - **Deny rules in agy's own matching**: a rule is a command prefix compared word by word after agy has split the line at `&&`, `;`, `|` and taken off wrappers such as `env -i` and `timeout 60`, and a `regex:` rule compares word by word too, with backslashes dropped. So each forbidden command is denied as it is, by path (`/usr/bin/git`), behind git's global options (`git -c x=y commit`, `git --no-pager push`), and any recursive `rm` (`rm src -rf`, `rm -r -f`); `sh -c`, `eval`, find with `-exec`, `-ok` or `-delete` (agy does not look inside it, so it is refused outright), and xargs running a forbidden command. A line with `{}` in it is not split, and is matched whole: rules for that find xargs, find, `git <subcommand>` and `rm -r` anywhere in it. They are patterns, a layer on top and not a guarantee: other spellings can get past them, so the git guard (and `.git`, read-only in the sandbox) holds for git, and the snapshot or the isolated copy holds for your files; use `-i` for changes, not `-w`.
  - **Its stream as agy writes it**: `{"event": …}` with the payload under the event's name (`result.response`, `result.usage`, `init.model`), tool steps that end in state `ERROR` when refused, and `result.denied_actions`. `--continue` resumes by conversation id; agy starts a new conversation for an id it does not know and says so only on stderr, which the run now shows as a warning. A run without an answer is a failure, never an empty answer: a refused command can end agy's turn with `SUCCESS`, no answer and exit 0. A used-up quota exits 3 with an `AGY_ERROR` line (`rate-limited`, so the chain moves on), an unknown model exits 1 (`model-unavailable`), a missing sign-in is `auth`. A prompt the model's safety filter blocks (`This request was blocked by Gemini's filters…`, status `SUCCESS`) is a failure, not the answer. `agy` is added to the "other agents" every worker is denied.
- **A run's own snapshot no longer blames the worker for every file.** A snapshot is a checkout without a commit, so git calls each of its files "added"; the check for what a worker wrote there counted them all, and every Antigravity read run came out a `READ-ONLY VIOLATION` (exit 5, answer not cached). Only what differs from the snapshot's index counts now.
- **A worker can add warnings of its own** to a finished run (Antigravity's lost conversation).
- **One list of forbidden commands** (`src/backends/deny.ts`) for Claude Code, Qwen Code and Antigravity, now with `rm -r`, `rm -R` and `rm --recursive` (OpenCode already denied them); a test keeps Gemini's rule file and OpenCode's profiles in step. Gemini's private home is now written atomically (retried, then written in place, while Windows holds the file open) and repairs a dangling sign-in link (a shared helper with Antigravity's).

## 0.23.0

### Answers
- **Complete lists and counts.** Audits kept finding answers whose references were right but whose lists left items out and whose counts were off (on PI-Desktop, 5 of 8 answers were partly right, mostly for that; one counted "about 40" tests where there are 59). The worker contract asked for none of it and told the worker to be economical. A read worker is now told, when the task asks for all of something, a list or a count, to search the whole scope instead of stopping at the first hits, to give the full list or the exact count in DETAILS and say how it found it, and to say under OPEN ISSUES what it did not cover; "be economical" no longer applies to such a search. The answer format is unchanged.
- **The auditor gets one reply form.** The audit's question was wrapped in the worker contract, so the auditor was also told to be economical (while asked to count again) and to end with the SUMMARY/DETAILS format (while asked to reply with `AUDIT:` and nothing else). It now gets the same rules without those two.

### Audits
- **A disputed answer can be corrected** (`"auditFix": true`, `PITROOM_AUDIT_FIX=1`; off by default). When an audit says PARTIAL or DISAGREE with disputed claims, the answer goes back to the worker that gave it, as a follow-up in its own session: check each disputed claim against the files (the auditor can be wrong too), answer again in full, and say which claims were accepted. One round: a correction is never sent back again. `pitroom show` and the card name the correction (`── fix: …`), and the correction says what it corrects.
- **A focused audit sample** (`"auditFocus": true`, `PITROOM_AUDIT_FOCUS=1`; off by default). The `audit` rate is doubled for a question that asks for all of something, a list or a count, doubled again for a worker whose audited answers were confirmed less than half the time (3 audits or more in 30 days), and halved for one whose last 5 or more were all confirmed. `--audit` / `--no-audit` win; the run records the chance it got and why (`auditFocus`).

### Evals
- **`pitroom eval QUESTIONS.json [-W worker]… [--json]`**: your own questions about your own code, with known answers, put to each worker as read runs of one group (no fallback, no audit, no cached answer) and scored the way `benchmarks/multi-repo` scores: a definition 1 for the exact `path:line` (0.5 for the right file), a count only for the exact number, a list the F1 of its paths. A truth is written down or looked up with `git grep` when the eval starts, so it stays right as the code changes. Prints one line per answer and a table per worker (score, per kind, failures, median time and tokens).

### Costs
- **A daily budget** (`"budgetDaily": 5`, `PITROOM_BUDGET_DAILY`; none by default): what the workers may cost per day, as reported or estimated, audits and corrections included. Past 80% a run warns; once it is spent only workers that cost nothing still run (a price of 0, or a worker whose recent runs all cost exactly 0), a run with none of them in its chain is refused (exit 3), and audits and corrections do not start. A run that is still going counts with its cost so far (reported, or estimated from your prices), read from its stream when the next run asks, so one long run, or a crew past its first steps, cannot let later runs start on a budget it has already spent; runs started at the same moment count from their first finished step.

### Workers
- **Qwen Code worker (beta)**: `-W qwen[:model]`, with the user's sign-in and model from `~/.qwen/settings.json` (any OpenAI-compatible provider, DashScope, a local model). Read runs use plan mode; write and isolate runs approve edits only inside the working directory (`auto-edit` would approve them anywhere: in a test an isolated run edited the real checkout), with the shell minus history-changing git. `--safe-mode` keeps the user's QWEN.md, hooks, skills and MCP servers out and stops the CLI's background memory extraction, which otherwise writes what a run saw into `~/.qwen/memories`; worktree, cron, memory, subagent and messaging tools are excluded (plan mode alone let `enter_worktree` make a branch). `--continue` works by session id. A used-up quota surfaces in about 80 s instead of after 10 × 60 s of retries. Checked against Qwen Code 0.25.0 with a scripted model endpoint (the fixtures are the real CLI's output); not yet with a real provider. See docs/backends.md.
- **Workers ranked by their record** (`"rankWorkers": true`, `PITROOM_RANK_WORKERS=1`; off by default): the worker and its fallbacks are ordered by the share of their runs that ended well in the last 30 days (rate limits left out) times the share of their audited answers that were confirmed. Only workers with 5 runs or more move, among the places such workers hold, in steps of 10%; a worker you name (`-W`, `-m`, a tier) is never reordered, and the run says when the first worker changed.

- **Kilo Code worker (beta)**: `-W kilo[:provider/model]`, the CLI of `@kilocode/cli`, an OpenCode fork. It gets OpenCode's per-run permission profiles through `KILO_CONFIG_CONTENT` (read runs: no edit tools, no shell, no secret files, nothing outside the project; write runs: no history-changing git, no bulk deletes), and a private state folder: with the user's `kilo daemon` up, `kilo run` would otherwise attach to it, and the daemon ignores the injected profiles and the git guard. Checked against Kilo 7.8.8 with a scripted model endpoint (the fixtures are the real CLI's output); not yet with a real provider. `kilo` is added to the "other agents" every worker is denied.
- **Hermes Agent is not a worker (yet).** It was looked at and left out: no read-only mode, file tools that write outside the project, shell commands auto-approved in headless runs, and no event stream. `-W hermes` says so; docs/backends.md lists what would change it.

### Dashboard
- **Crew actions.** A crew's card has **Stop all** (its running and queued runs) and **Discard all** (its finished, unapplied isolated copies), each asking once more, and **Retry command**, which shows the `pitroom run … -g CREW --bg` commands that start its failed, timed-out or stopped runs again, to copy. The page still never starts a run itself.
- **Retry commands for Windows.** On Windows a crew's **Retry command** is written for PowerShell: single quotes with `''` inside, Windows paths as they are, and no `--` before the task (Windows PowerShell 5.1 drops it), unless the task itself starts with `-`. Elsewhere they stay POSIX shell commands.

### Tests
- The audited-run UI test is skipped without Chrome, like the other UI tests (it failed on machines without one).

## 0.22.0

### Workers
- **`--continue` works with Gemini.** It was refused ("cannot continue sessions") because Gemini CLI's `--resume` was known to take an index or `latest`, which is not safe with parallel workers. It takes the session id as well (checked live on 0.62: a follow-up remembered what the first run read), and the id is in the stream's first event, so Pitroom resumes by it like with the other workers: `pitroom run --continue last "…"`, or `continue` in `pitroom_run`.

### Dashboard
- **A crew is one card.** On the Live tab, runs that share a group (two or more: `pitroom run -g name`, a `pitroom_run` with `tasks`) now show as one card: the group name, the workers that are in it (`opencode ×3`), how many runs, how many are running, done or need attention, a progress bar, the tokens and the estimated saving of the crew, and when it started. It opens onto its runs, which are the usual cards; a crew that is still working is open by itself. A group of one run, and runs without a group, stay plain cards; the group picker still lists one crew's runs flat. A crew with a run among the newest is returned whole, so "Show older runs" never leaves it with fewer runs than it has.

## 0.21.0

### Windows
- **A real git guard on Windows.** Until now the guard (a worker may not commit, reset, push, `git add`, `clean` and so on) was a `sh` script and Windows had none. Now the ref and push guard (git's own env config with a `reference-transaction` hook) is on there too, and the `git` shim runs on the `sh.exe` that Git for Windows brings (`git.cmd` for cmd.exe and PowerShell, `git` for Git Bash). A worker that starts git without a shell skips the shim and is left with the config layer. The guard tests, which were skipped on Windows, run there now; `pitroom doctor` reports the shim as ready or says what is missing.

### Costs
- **A price catalog that keeps itself up to date (opt-in).** `"priceFeed": true` (or `PITROOM_PRICE_FEED=1`): at most once a day, in a background process after a run (a run never waits for it), Pitroom fetches the public models.dev price list (the one OpenCode reads; USD per 1M tokens of about 8,000 models) and keeps a trimmed copy (about 400 KB) in its state directory; a failed or implausible answer keeps the old copy and is not retried for an hour. It is a fallback behind your own `workerPrices`, and the receipt says which was used (`estimated from models.dev prices`). `"primary"` can then be any model id of the catalog for the savings comparison, so it no longer goes stale (before: four fixed presets). New command `pitroom prices [--refresh] [--json]`, a doctor line, and settings `priceFeedUrl` and `priceFeedHours`. **Off by default**, because until now Pitroom's own code made no network request at all: PRIVACY.md says what the request carries (nothing about you; a plain GET) and what it shows (your IP address to models.dev).
- **Prices for the CLIs that report no cost.** Codex and Gemini give tokens but no cost, so a run's `worker cost` was `n/a` and counted as free in the savings, which overstated them. The new config `"workerPrices": {"codex:gpt-6.1-sol": "1.25,10,0.125"}` (USD per 1M tokens, "in,out[,cachedIn]", keyed `backend:model` or `backend`) lets you say what they cost: the cost is then estimated from the tokens, shown as `~$0.016 (estimated from your workerPrices)` in the receipt and marked estimated in the dashboard, kept in the ledger and history, and taken off the savings. A cost the CLI reported always wins. `pitroom doctor` warns about a worker in your chain that reports no cost and has no price. Pitroom still knows no vendor prices and fetches none: the numbers are yours.

## 0.20.0

### Notifications
- **A desktop notification when a background run has ended.** Off by default; `"notify": true` in the config (or `PITROOM_NOTIFY=1`). A run that went to the background (`--bg`, a crew, an MCP call) says `Pitroom ✔ research done` with its task, time and changed files; a failed, timed-out or stopped one says so. Runs that went well but took less than `notifyAfter` seconds (default 15) and audits are left out (a failure is always announced), and a crew says so once, when its last run ends, judged as a whole (from its earliest start, by its worst run). A worker process that is killed outright never gets to say so. macOS (`osascript`) and Linux (`notify-send`) are built in; `notifyCommand` runs your own command in a shell with the text in `PITROOM_NOTIFY_TITLE` / `PITROOM_NOTIFY_BODY` (ntfy, a chat webhook, a sound), which is also how to get one on Windows.

### MCP
- **A live view for MCP clients.** A run that an MCP client starts and that is still going after a few seconds starts the dashboard (`pitroom dash --detach`, reused if it is up) and the "still running" result, also from `pitroom_wait`, carries its address with the instruction to open it in the app's own browser pane (the Claude Code and Codex apps have one), else to give it to the user. Before, only the skills told an agent about the dashboard, so an agent that used the MCP tools never mentioned it. A run that finishes quickly starts nothing; the system browser is never opened. The config's `"mcpDash": false` (or `PITROOM_MCP_DASH=0`) turns it off.

### Stats
- **Rate limits no longer count against a worker.** Runs that failed on a rate limit or quota are left out of `pitroom history stats` and the dashboard's Stats (run counts, success rates, times, tokens) and shown apart as rate-limited: they say nothing about the worker's work, and on free models they made good workers look bad (in one history, 257 of 286 failures were rate limits). The config's `"countRateLimits": true` counts them as before.
- A run records why its worker failed (`failureKind`: `rate-limited`, `model-unavailable`, `auth`, `other`); older records are recognised by the hint Pitroom adds to a rate-limit error.

### Fixes
- **Secret-looking files are recognised in any letter case.** `ID_RSA`, `.ENV`, `PROD.ENV`, `Credentials.json`, `SECRETS.YML`, `.NETRC` were not flagged (the check was case-sensitive for those names), though on macOS and Windows they are the same files as their lower-case spellings: a read run then ran in the project instead of a clean snapshot, and the heads-up did not mention them. Found by the worker that wrote the direct tests for `secrets.ts`.
- **A dashboard card could stay on its placeholder.** The page skipped every request while the browser said the page was hidden and waited for a `visibilitychange` that embedded browsers (the browser panes of the Claude Code and Codex apps) may never send; a card opened there showed grey boxes until the next poll, ten minutes later for a finished run. The first request is now always made; only the repeated ones are skipped while hidden.
- **An audit read the answer's paths as missing.** An answer is written for you, with the paths turned back into your project's (`/Users/me/proj/src/a.ts:3`); the auditor works in a clean snapshot of its own, where that path does not exist, and disputed it ("this path does not exist in this project"). The project's paths now reach the auditor relative to its working directory, and the prompt says so. In one history, 2 of 12 non-agreeing audits were this; re-auditing them: one now agrees, the other still disputes a real claim.

### Docs and tests
- The README's reference parts are folded into accordions (the first screen shows about half as much text; headings and links are unchanged), and the PI-Desktop benchmark says what a later audit found: of its eight answers 3 agreed and 5 were marked partly right, mostly lists that leave things out.
- Direct tests for the git guard, slots and locks, secret detection, receipts, the run store and process spawning, the MCP resources and prompts, and the doctor checks, which were only covered through the CLI; most were written by Pitroom workers in isolated copies and reviewed. A flaky MCP HTTP test was fixed at its cause (a blocked event loop reused sockets the server had closed).
- `benchmarks/outcome-prediction`: what Pitroom's own history can predict (whether a run will fail, whether an answer will be audited as right). Result so far: failures are rate-limit bursts a worker's recent record explains, and the labels about answers are too few to learn from.

## 0.19.0

### Doctor
- `pitroom doctor` has a **Use** section: with no runs yet it says so and how to start ("ask your agent to use Pitroom", or `pitroom run "where is <something> defined?"`); afterwards it says how many runs there have been and when the last one was. Skills can be installed and an agent may still never think of Pitroom: this is the first thing a new user sees.

### Fixes
- **`pitroom dash --detach` could not find a dash that was up.** The registry entry (`dash.json`) was deleted whenever the dash did not answer within 1.5 s, or when the file was read while the server was writing it; the command then reported "did not start" with the server running (seen as a flake on Windows and once on macOS). The entry is now removed only when its process is gone, and is written through a temp file.

### Docs
- Cursor has its own entry in the Quick start (`pitroom install --mcp --client cursor`), with what is and is not verified: Cursor's documentation lists `~/.agents/skills` and `~/.claude/skills`, where `pitroom install` links the skills; we have not run it in a Cursor session, and a forum report says its CLI does not load `~/.agents/skills`.

## 0.18.0

### Windows
- The test suite runs on `windows-latest` (Node 22 and 24) in CI. Ten tests that need `sh`, POSIX file modes or the git guard are skipped there.
- `pitroom install` makes a `pitroom.cmd` launcher; `pitroom doctor` starts it through a shell and warns that the git guard is not available.
- Fixes found by running there: a directory spelled `RUNNER~1` and the same one spelled `runneradmin` were taken for two places (isolate runs started in a directory that did not exist), so paths are compared as the file system names them; a bare `ipc.ts:12` reference was not matched to `src\main\ipc.ts`; the secret-looking files in a warning used backslashes; a missing `--verify` command (`is not recognized`) was shown as a failing test; `statusline --then` needs a shell that exists; the Tailwind build step used a symlink; run records could not be replaced while `watch` or the dashboard had them open (`EPERM`), so it retries.
- A spawn that fails because the working directory is missing says so, instead of "<command> not found".
- `.gitattributes` checks out with LF everywhere.

### Dashboard
- **Stop and Discard from the page.** A running card has a Stop button and a finished, not yet applied `--isolate` card has Discard, each with a confirmation. These are the dashboard's first writes, and the only ones: it still never starts a run or applies a patch. `POST /api/run/<id>/stop` and `/discard` need the secret the page was served with (random per start, compared in constant time) in `x-pitroom-token` and the dash's own `Origin`; anything else is 403, a POST elsewhere is 403, another method 405. A run that cannot be stopped or discarded (not active, not isolate, already applied or discarded) is 409.
- `pitroom stop` and the dashboard share one `stopRun`.

### Fixes
- A stop request is recorded in a file of its own (`stop-requested` in the run's folder), not only in `meta.json`: the run's process writes `meta.json` too, and its write could drop the flag, so a stopped run showed as "worker process exited unexpectedly" (found on Windows, where the process dies at once on the signal).
- `pitroom dash --detach` waits up to 20 s for the server (it was 6 s) while it imports old runs into the history.

## 0.17.0

### Answer cache
- The same read question on the same code gets the earlier answer back at once instead of a new worker run (`pitroom ⟲ cached answer · … · no worker ran`). The key is the question (whitespace does not count), where it was asked, the attached files' contents, where the worker reads (a clean snapshot or in place) and the project's exact state: HEAD and a tree of every working file, uncommitted and untracked included (made with git's own index, so unchanged files are not re-hashed). Only answers that held up are reused: a finished read run with an answer, every reference verified, nothing written, and no audit still running or disagreeing, for `cacheDays` (default 7; 0 turns it off; `PITROOM_CACHE_DAYS`). Follow-ups, web runs, plan tasks, reviews, audits, `--audit`, `--verify`, crews and changes are never cached; `--fresh` asks a worker anyway and its answer is reused from then on. Git-ignored files and the worker/model are not part of the key (documented; `--fresh` for those). With `--bg --json` the earlier run comes back already done, marked `"cached": true`.

### MCP server
- **Smaller tool definitions.** Ten tools instead of eighteen, nothing lost: parallel work is `pitroom_run` with `tasks` (was `pitroom_crew`), every report is `pitroom_info` with a `topic` (`runs`, `history`, `stats`, `savings`, `models`, `cooldown`, `config` (new), `doctor`; were seven tools), `pitroom_show` gives a running run's progress (was `pitroom_status`, and `run` now defaults to the latest), and `pitroom_stop` with `cooldowns` clears the cooldowns. Descriptions are shorter. The definitions sit in the client's context for the whole session: about 1.9k tokens now, 3.3k before. An option that does not go with a topic is an error that names the ones that do.
- **Run notifications.** A client can subscribe to a run's resource (`resources/subscribe` on `pitroom://run/<id>` or its `/patch`) and is told when the run changes state (for `/patch` also when it changed more files) or is gone (`notifications/resources/updated`); every client is told when the newest run changes (`notifications/resources/list_changed`; runs starting within one check are one notification). Read from the run records every 2 s, only while a client can be told; at most 100 subscriptions per client. An event stream nobody uses (no request, no event for an hour) is closed with its session. Over HTTP a GET with `Accept: text/event-stream` opens the session's event stream, where these arrive (one stream per session, kept alive with comments); a client without one is told once it opens it. Few clients act on these yet; the tools work the same without them.

### Fixes
- `pitroom review` in a linked git worktree: the review package was written to the worktree's git directory, which lies outside the worktree, and a sandboxed reviewer (OpenCode) was refused reading it, so the review had nothing to review. There it now goes to `<worktree>/.pitroom/` (added once to the repository's `info/exclude`, so `git status` stays clean) and is removed when the review ends. Found by having Pitroom review its own branches from a worktree.

### MCP Registry
- `server.json` describes Pitroom for the [MCP Registry](https://registry.modelcontextprotocol.io) (`io.github.ATASTECH/pitroom`: the npm package, stdio, `pitroom mcp`), and `package.json` has the `mcpName` the registry checks. `npm run bump` keeps its version in step, and turns an `## Unreleased` CHANGELOG section into the version's entry.

### From real-world tests (Codex driving Pitroom over MCP)
- **`--verify` under an MCP client.** An app that starts Pitroom often passes a bare `PATH`, and `npm test` was "command not found" (exit 127). The verify command now also finds the Node running Pitroom (npm and npx sit next to it) and the usual install places, after your own `PATH`; a command that still is not found is reported as "could not run (exit 127: command not found)" with what to do, not as a failing test.
- **A failed `--verify` is no longer shown as success.** The report says `⚠ done · verify failed` instead of `✔ done`, an MCP result is an error (`isError`, as is a read-only violation), and the dashboard shows a warning icon on the card and lists the run under **Needs attention**.
- **Audits check the question, not only the references.** The auditor must check every condition the question sets (scope, exclusions, "all", "only", counts), look for missing and extra items in a list and recount a count; AGREE needs all of them. In the tests an answer that listed 8 files outside the asked directory got AGREE from two of three auditors, because its references were valid.
- **Skills over MCP.** An agent using the MCP tools did not think of Pitroom's skills. The server's instructions now name them and say to use the matching one, `pitroom_run` points to `using-pitroom`, and every skill is also a prompt of the same name (its text, with how the CLI commands in it map to the tools), for clients that have no skills.
- **`pitroom review --range A..B` shows the branch's own change**, from where it left A, as a pull request does. When A had moved on since (another PR merged), the diff also showed A's newer commits as if the branch undid them.
- An OpenCode model answering "Endpoint is unavailable" (HTTP 400) is treated as rate-limited: it cools down and the next worker runs (this already worked; it now has a test).

## 0.16.0

### MCP server
- **Progress notifications.** A call that waits for a run reports how it is doing every few seconds (`notifications/progress`, when the client sent a progress token), so the agent sees what the worker is doing; a client that resets its timeout when progress comes in (the protocol allows it, not every client does) does not give up on a long run.
- **Cancellation.** A client that cancels `pitroom_run`, `pitroom_crew`, `pitroom_review` or `pitroom_audit` (`notifications/cancelled`) stops the run or group it started and gets no answer, as the protocol says; a cancelled `pitroom_wait` only stops waiting. A client that sends its requests and closes the pipe still gets the answers.
- **Resources.** The latest runs are resources, `pitroom://run/<id>` (the report) and `pitroom://run/<id>/patch` (the exact diff), with resource templates; anything else is "not found" (-32002).
- **Prompts.** `research`, `implement`, `review` and `crew`, with their arguments checked.
- **Nine new tools** (18 in all): `pitroom_crew` (independent tasks in parallel as one group), `pitroom_list`, `pitroom_history` (search earlier answers), `pitroom_stats`, `pitroom_savings`, `pitroom_models`, `pitroom_cooldown`, `pitroom_doctor` and `pitroom_revert` (undo a write run); `pitroom_run` takes `continue` for a follow-up in the same worker session, and `pitroom_apply` can apply a group.
- **HTTP transport.** `pitroom mcp --http [--port N]` serves the same server over Streamable HTTP at `http://127.0.0.1:7117/mcp`, for clients that connect to a URL. Local by construction: 127.0.0.1 only, a bearer token (generated on first start into `<state dir>/mcp-token`, mode 0600, or `PITROOM_MCP_TOKEN`; compared in constant time), and a Host or Origin that is not local is refused with 403 (DNS rebinding). Sessions per client (`Mcp-Session-Id`), so a cancel only touches the cancelling client's request even when two clients use the same request id; a call that sends a progress token is answered as an event stream. Ending a session (DELETE) or stopping the server ends the waiting, not the runs. When 64 sessions are open, the one unused longest makes room for a new one. Checked with the real Claude Code client (`claude mcp add --transport http …`, `claude mcp list`: connected).
- `pitroom mcp -d DIR` (stdio or HTTP) works in that project, for clients such as Claude Desktop that start the server somewhere else; `--port` without `--http` is a usage error.
- The server is split into protocol (`mcp.ts`), tools (`mcp-tools.ts`), resources and prompts (`mcp-extras.ts`) and what they share (`mcp-support.ts`).

## 0.15.0

### `pitroom install --mcp`
- Registers `pitroom mcp` in the MCP clients found on the machine, so setting it up is one command: Claude Code, Codex and Gemini CLI are changed with their own `mcp add` command (user scope where they have one), Cursor and Claude Desktop have their JSON config merged (other servers and settings kept, a `.bak-pitroom` backup the first time, a file that is not valid JSON left alone). `--dry-run` only says what it would do, `--client cursor,claude-desktop` limits it, `--no-skills` skips linking the skills, and `pitroom uninstall` removes the registrations again (a client whose command is gone cannot be asked to, which is reported and exits 1).
- The command registered is the launcher by its full path (apps such as Claude Desktop start without your `PATH`), and only when that file really is a Pitroom launcher. Whether a client already has the server is read from its config file, never by starting the server; a client that runs a different command (a Codex entry included) is updated, and `--force` registers again.
- `pitroom doctor` has an MCP section: where `pitroom mcp` is registered, and a warning for a client that runs another command.
- Checked with the real `claude`, `codex` and `gemini` commands in a throwaway home: right entries written, a second run "already registered", `uninstall` removed exactly those. The change was reviewed by a free Pitroom worker before merging; its findings (a foreign file at the launcher path, unguarded writes, the Codex command not compared, uninstall failures, a few messages) are fixed.

## 0.14.1

### Docs
- The dashboard images and the GIF show audits (an `audited · agrees / disagrees` badge, the audit run's own card, the disputed claims on an opened card) and a worker skipped because its quota ran out ("Skipped … cooling down until 14:05"); the Stats image has the new Audited column (confirmed / audited per worker). The README's Dashboard section explains them. The npm page shows the README of the published package, so this is where it reaches it.

## 0.14.0

### MCP server
- `pitroom mcp` serves Pitroom as a [Model Context Protocol](https://modelcontextprotocol.io) server on stdio, so any agent that speaks MCP (Cursor, Claude Desktop, Claude Code, Codex, Gemini CLI, …) can use it as tools instead of shell commands and skills: `pitroom_run` (read, isolate or write), `pitroom_wait`, `pitroom_status`, `pitroom_show`, `pitroom_review`, `pitroom_audit`, `pitroom_apply`, `pitroom_discard` and `pitroom_stop`, each with a JSON schema and hints (`apply` is marked destructive). Set it up with `claude mcp add pitroom -- pitroom mcp`, `codex mcp add pitroom -- pitroom mcp`, `gemini mcp add pitroom pitroom mcp`, or an `mcpServers` entry for Cursor and Claude Desktop (see the README).
- Each tool runs the matching `pitroom` command, so every rule of the CLI applies unchanged (permission profiles, git guard, isolation, read snapshots, cooldowns, audits) and the tools cannot drift from the CLI. A run is waited for up to `waitSeconds` (default 50, at most 540), then comes back as "still running" with its id for `pitroom_wait`. No new dependency: a small JSON-RPC implementation (protocol versions 2025-06-18, 2025-03-26 and 2024-11-05, batches, the standard error codes); only JSON reaches stdout.
- Tested against the protocol with a real server process, and with a real client: Gemini CLI connected, called `pitroom_run` for a question, got the worker's answer with its references verified and collected an audit. Limits: stdio only, no MCP resources, prompts or progress notifications yet (the agent polls with `pitroom_wait`).

### Fixes
- `pitroom stop` on a run whose process is still starting: the process has no signal handler yet and died on the signal, and the run showed "failed: worker process exited unexpectedly". `stop` now says first that a stop was asked for, and such a run is "stopped". This was the cause of a flaky test (`stop -g …`).

## 0.13.0

### Read snapshots
- A read run in a directory that holds secret-looking files (`.env`, `prod.env`, private keys and keystores, `.netrc`, `credentials.json`, `secrets.json`) now reads a **clean snapshot** of your project instead of the directory, so those files are simply not there, whatever the worker CLI would have allowed. Before, the only protection was the worker's prompt and a warning (OpenCode and Claude Code refuse `.env` in their file tools, Codex does not, Gemini CLI 0.62 ignores our deny rules). Checked live with Gemini: `server.pem` in the snapshot came back "File not found".
- The snapshot is your project's current state (uncommitted and untracked files included) minus git-ignored files and anything secret-looking, a tracked secret too. It is made from git objects, kept once per state and shared by every read run on it (twenty workers, one snapshot), and nothing is copied back: a read run has nothing to land. Its files are read-only. Unused ones are removed after three days, beyond the newest six, or by `pitroom clean`. On an 8,000-file repository the first snapshot took about 3 seconds (167 MB) and later runs 0.6 seconds.
- With no secret-looking files nothing changes: the worker runs in place. `--in-place` (or `"readIn": "project"`, env `PITROOM_READ_IN`) reads the directory itself, for example when a task needs build output; `"readIn": "snapshot"` always uses one. The paths a worker cites are turned back into your project's, follow-ups stay in the snapshot, and edits (`-i`, `-w`) and reviews are not affected. If a snapshot cannot be made the run falls back to the directory and says so.
- More names count as secret: names ending `.env`, `.key`, `.jks`, `.keystore`, and `secrets.json|yml|toml` (templates such as `.env.example` still do not).

### Tests
- The warning test covers both ways: a snapshot by default, the old heads-up when reading in place.

## 0.12.0

### Cooldowns
- A model that says "rate limited" (a free daily quota used up, an overloaded provider) is remembered for a while, so the next runs go straight to the fallback instead of each one trying the exhausted model first and waiting for it to fail. The wait comes from the provider's message when it gives one (`retry in 4h28m`), else a guess: 4 hours for a daily quota, 20 minutes for overload; at least a minute, at most a day.
- A model on cooldown is skipped only while another worker is left to run; if it is the only one it is still tried. Cooldowns expire on their own.
- The report says `skipped: … (cooling down until 14:05: …)`, the dashboard card shows "Skipped …", `pitroom doctor` warns with the time, and `pitroom cooldown` lists them (`--clear` tries them again). Only rate-limit failures count, not a missing model or a sign-in problem.

## 0.11.0

### Gemini CLI as your primary agent
- Pitroom installs into Gemini CLI as an extension: `gemini extensions install https://github.com/ATASTECH/pitroom` gives it the 14 skills and a short context file that introduces Pitroom (`gemini-extension.json`, `gemini-context.md`). Gemini CLI also still works as a worker (`-W gemini`); the two are separate. Gemini asks you to confirm the extension. Its session-start hook text did not reach a Gemini session in a test (Gemini probably runs extension hooks only once you trust them), so the context file is what introduces Pitroom there.
- `hooks/hooks.json` is now valid for both Claude Code and Gemini CLI (a Gemini extension reads that file too and warned about Claude Code's `PostToolUse` event on every session): it holds SessionStart only, with a command that fills `${CLAUDE_PLUGIN_ROOT}` in Claude Code and `${extensionPath}` in Gemini CLI. The card after each `pitroom` command is Claude Code's alone and moved to `hooks/claude-hooks.json`, named by `hooks` in the Claude plugin manifest. `npm run bump` and the release test keep `gemini-extension.json` in step with the version.

### Doctor
- Worker CLIs that are installed but not in your config now get a section ("Gemini CLI (installed, not in your config)") with how to use them, so a new worker is not invisible. They never count as warnings, and a CLI that is not installed stays out of the way.
- A Gemini API key that Gemini CLI keeps itself is no longer reported as "not signed in".
- Doctor warns when Pitroom is a Gemini extension and its skills are also linked into `~/.agents/skills`: Gemini would load them twice.

### Docs
- The README has a Gemini CLI install block and a row in the install table.

## 0.10.1

### Docs
- The README names Gemini CLI in the quick start (with the API-key requirement), the features, the examples and `pitroom models`; the Gemini star joins Claude and Codex in the hero image. The skills and the marketplace text list Gemini CLI too. The npm page shows the README of the published package, so this is where it reaches it.

## 0.10.0

### Audits
- A finished read run's answer can be re-checked in the background by another worker, which verifies the key claims against your project and replies `AGREE`, `PARTIAL` or `DISAGREE` with the claims it disputes. Pitroom already checked that every cited `path:line` exists; an audit checks that what is said about it is true.
- Ways to use it: `pitroom audit RUN [-W worker]` now; `pitroom run --audit` / `--no-audit` per run; `"audit": 0.1` in the config (or `PITROOM_AUDIT=0.1`) for about one read run in ten, chosen by a stable hash of the run id. The auditor is the `audit` tier, else `cheap`.
- **Off by default.** An audit costs about the rate times the answer's own tokens, runs detached after the run and never delays or fails it. The auditor is never the worker and model that gave the answer, and does not fall back to it; with no other worker nothing starts and `pitroom doctor` says so. Only read runs are audited, never reviews, changes or other audits.
- The verdict and the disputed claims are on the audited run (`pitroom show`, the dashboard card with an `audited · agrees/disagrees` badge and a note, History), and Stats has an Audited column per worker (confirmed/audited). Audits are not counted as runs and are not in the savings ledger.
- An audit is a sample, not a guarantee: the auditor is a model too and can share a blind spot.

### Tests
- Test cleanup retries when a background process (Chrome, a dash server, an audit) is still writing as a test directory is removed (an `ENOTEMPTY` flake seen on CI).

## 0.9.0

### Gemini CLI worker (beta)
- A fourth worker: `-W gemini` (or `gemini:<model>`). Read runs use Gemini's `plan` approval mode, isolate and write runs use `auto_edit`; never `--yolo`. Shell commands that change history or delete in bulk (`git commit`, `git push`, `rm -rf`, `sudo`, other agents) are refused by Pitroom's policy files (`policies/gemini`), which ship in the package.
- Workers run in a private Gemini home (`<pitroom home>/gemini-home`): your hooks, MCP servers, skills and global `GEMINI.md` are not loaded, and your sign-in method is carried over. Folders you trusted in Gemini stay trusted; `PITROOM_GEMINI_TRUST=1` trusts others (`--skip-trust`).
- Needs a Google AI Studio API key (`gemini` stores it, or `GEMINI_API_KEY`): Google refuses account sign-in for this CLI (`IneligibleTierError`). Pin a model, e.g. `-W gemini:gemini-3.8-flash`: the 2.5 models are no longer served to new keys, and the free tier has a small daily quota per model. Tokens are reported, cost is not.
- Tried against Gemini CLI 0.62; real runs are recorded as test fixtures. **Not enforced by Gemini 0.62, so do not rely on it:** the secret-file deny rules (`.env`, `*.pem`, keys): use `--isolate`. The web-tool rule was not verified. Details in `docs/backends.md`.
- The dashboard shows Gemini's logo and mascot, and `doctor` has a Gemini section.

### Tests and docs
- Browser tests for the dashboard (`test/ui.test.mjs`): system Chrome over the DevTools protocol, skipped when Chrome is missing. They cover opening and closing a card, a `#run-id` link, an isolate run's highlighted diff and the Stats logos.
- README screenshots and the GIF are regenerated: a file opened to its diff, Stats with worker logos, a running Gemini worker.
- The adapter test fixtures' `*.stderr.log` files were git-ignored by `*.log` and so missing from the repository (their tests were skipped there); they are tracked now.

## 0.8.1

### Dashboard
- The Stats table shows each worker's logo next to its badge.
- Stats no longer lists an `unknown` worker with no runs: an old savings record (from before pluggable workers: no backend, a model without its provider) now counts for its own worker row, so the per-worker figures still add up to the total.
- The step list's scroller stays mounted so the list animates closed with its content, and a tap on a touch screen no longer leaves auto-follow off while you are at the bottom. A file path containing `", "` still matches its edit step.

## 0.8.0

### Dashboard
- An edited file in a run card opens as its diff: line numbers, added and removed rows, syntax highlighting (Shiki: TypeScript, JavaScript, TSX, JSX, JSON, CSS, HTML, Python, Bash, YAML) and a copy button. Messages and tool results get their own rows with a status, and the step list has a scroller with a rail and a "Last step" button that follows new steps while you are at the bottom.
- The dashboard files grow from about 0.7 MB to 1.9 MB for the highlighter; the npm package from 422 kB to 592 kB.
- A renamed file whose path starts with `a/` or `b/` keeps its real name in the diff.

### Fixes
- `pitroom init` asks OpenCode for its models twice: the first call can come back empty while OpenCode's service starts, which made init see no models and suggest no fallback.

## 0.7.0

### Codex
- The Codex plugin registers hooks (`hooks/codex-hooks.json`, named in `.codex-plugin/plugin.json`): Pitroom is introduced at session start, so the agent knows it even when Codex drops skill descriptions because many skills are installed, and a job card follows each `pitroom` command. Codex asks you to trust the plugin's hooks once. The hooks go through `pitroom` on PATH (`pitroom hook-start` is new) and stay silent when it is missing. Checked against Codex 0.159.

### CLI
- `pitroom init` proposes a starter config from the worker CLIs and OpenCode models you have: a fallback chain from your free models, tiers when more than one CLI is installed. It never picks your model, and writes only with `--yes` (`--force` to replace a file, which is kept as `.bak`).
- `pitroom doctor` groups its checks (Setup, Worker chain, one section per worker CLI, Skills and agents), ends with one verdict line and a Next list of the commands the findings point to, and warns when the first `node` on PATH is too old. Colour only on a terminal (`NO_COLOR` and `FORCE_COLOR` are honoured); `ls`, `status`, `history` and run reports colour the state too.
- The `pitroom` command is now a small launcher that finds a Node 22.13+ (`PITROOM_NODE`, nvm, Homebrew, `/usr/local`) when the shell's own `node` is old, instead of crashing with a syntax error; without one it says how to fix it.
- A timed-out run's report says what to do: raise the limit with `-t` (or `PITROOM_TIMEOUT`) for a long job, or `--continue`.

### One figure for savings
- The Stats tab (and `pitroom history stats`) takes its saved figures, total, per worker and per day, from the ledger, the same ones the Live tab, `pitroom savings` and the status line add up. They used to be calculated twice and could differ.
- A run that finished while another process was marking it as crashed no longer loses its usage and savings.

### Dashboard
- Cards name the model the worker really ran (what the CLI reported), not just `opencode`; terminal cards do too.
- The close button closes the card (its click used to bubble into the card's open handler and re-open it). The step list scrolls by hand while a worker runs and follows new steps only while you are at the bottom.
- A `#run-id` link opens that run as the same expandable card the lists use, pinned above the page, and clears the link when closed; `/api/run/:id` carries the card. A page opened in a background tab fetched nothing until shown: fixed.
- The state icons explain themselves on hover and focus (a clock is a timeout).
- No `NaN%` for a worker the history has no run for.

## 0.6.10

### Verified answers
- A reference written as a bare file name or a partial path (`ipc.ts:218`, `src/main/ipc.ts:218`) is now looked up in the project, so it no longer counts as "file not found" just because the worker left out the directory. If several files match, one that holds up is enough.
- A call written like a reference (`Schema.parse:432`, `orchestrator.start:638`) is not a file reference and is no longer counted. On a real run this turned "7/18 verified" into "13/13"; the references that really did not match are still reported.

### Safety
- A run warns when the directory its worker runs in holds `.env` files, private keys (`*.pem`, `id_rsa`…) or `credentials.json`: the worker is told not to read them, but nothing stops it. The warning is on the report and when a run starts with `--bg`. For `-i` it names only the files the isolated copy would contain (a git-ignored `.env` is not copied). `PITROOM_NO_SECRET_WARNING=1` silences it.

### Smaller
- OpenCode with no pinned model no longer warns about `--effort` on every run: there is nothing to attach the level to, so it is left out quietly.
- A detached dashboard stops after an hour without a request (it was four hours).
- Every run card shows its worker's logo, and its animated mascot while it runs; the skills tell the agent to open the dashboard in the app's own browser pane (not with `--open`, which launches the system browser).

## 0.6.9

### Dashboard
- Every run card shows which worker ran it: its logo under the state icon, and while the worker is running its animated pixel mascot (Claude Code, Codex and OpenCode; the characters are from [CodeIsland](https://github.com/wxtsky/CodeIsland), MIT, credited in `THIRD_PARTY_NOTICES.md`).

### README
- A short screen recording of the dashboard at the top, and screenshots with the new cards. `scripts/demo-dash.mjs` records it too when `ffmpeg` is installed.

## 0.6.8

### Dashboard
- The History tab lists runs as the same expandable cards as the Live tab (with how long ago each started), so a past run opens in the same panel: task, steps, result, changes, details. The side sheet only remains for a `#run-id` link.
- The Stats tiles fit large amounts (a heavy week no longer overflows the "Est. saved" tile).

### README
- Screenshots of a livelier sample week; the Stats and Live screenshots are no longer captured with a card left open. The sample savings card now adds up with the sample history.

## 0.6.7

### Dashboard
- The expanded run card keeps its header in place and scrolls the rest (a shadcn `ScrollArea`), and its close button sits in the card's corner.
- Scrolling boxes fade out at their edges while there is more to scroll (the expanded card, the result and diff blocks), and so does the window itself.
- A review's card shows a short count of its findings instead of the raw verdict line, and its result starts at the findings; a Task block that only repeats the title is left out.
- The Live filter and the Stats period use the same sliding-pill tabs as the page tabs; the history timestamp tooltip is the themed, keyboard-focusable one; scrollbars are thin and in the theme's colours.
- "Saved" is labelled "Est. saved" with an (i) that says what it is: an estimate against the primary model's list price (`price` in `/api/state` and `/api/stats`), not money back.
- A dashboard left running serves the files of the build on disk: it re-reads them when they change, so an upgrade or rebuild no longer needs a restart to show up. The footer says it stops itself when left idle and how to stop it now.

### Savings card and README
- `pitroom savings --card` draws the card in the dashboard's look (dark surface, orange mark, green savings, bordered tiles).
- The README has a Dashboard section with screenshots of sample data (`scripts/demo-dash.mjs` makes them) and lists the dashboard and the history among the features.

## 0.6.6

### Node.js 22.13 or newer
- Pitroom now needs Node.js 22.13+ (`engines`, the launcher, the CI matrix of 22 and 24, the build target). It is the first release line with a built-in SQLite (`node:sqlite`) that needs no flag, which the run history uses.

### History in SQLite
- Every finished run is written to `history.db` (built-in `node:sqlite`, FTS5): the task, worker and model, time, tokens, savings, the worker's steps, its answer and the diff, plus the whole record.
- `pitroom history [TEXT]` searches and filters (`--model`, `--state`, `--group`, `--since`, `--limit`, `--json`); `pitroom history stats` shows runs, success rate, average time and tokens per worker and model; `pitroom history import` takes in older runs (it also runs by itself on first use).
- After a run the raw event stream is compressed (about a sixth of its size) and the stderr log is kept only for runs that did not succeed. `pitroom clean` now keeps the history: `show`, `show --patch` and a short run id keep working for cleaned runs.
- The dashboard serves `/api/history` and `/api/stats`.

### A new dashboard
- `pitroom dash` is now a React app built from [shadcn/ui](https://ui.shadcn.com) components on [Base UI](https://base-ui.com), with [Shadix UI](https://shadix-ui.vercel.app)'s expandable card and [beUI](https://beui.dev)'s agent activity stream, and tabs: **Live** (running and recent runs as cards that grow, with a shared-layout animation, into a panel with the task, the worker's steps, the result, the diff and the details), **History** (full-text search and filters over the SQLite history, a table, a side panel per run) and **Stats** (success rate, time, tokens and savings per worker and model, runs per day). Light and dark themes.
- It is built once into `dist/ui` (esbuild and the Tailwind CLI, from `ui/`) and served as two static files; the CLI still has no runtime dependencies. The page's Content-Security-Policy allows only its own files and one hashed inline script.

### Seeing Pitroom in the Claude Code and Codex apps
- `pitroom dash` serves a live, read-only page of every run on `127.0.0.1` (state, worker and model, time, steps, tokens, savings, result; click a run for its report). `--detach` starts it in the background and prints the address (a running one is reused), `--stop` ends it, `--open` opens a browser, and it closes itself after four idle hours. The host must be `localhost`, `127.0.0.1` or `[::1]`, and only GET is answered.
- `pitroom watch --brief` prints one card line when a run starts, when it falls back and when it ends, then a total: made for Claude Code's Monitor tool and for a Codex command block.
- Click a card in the dashboard to see what the worker was asked (the task), what it did step by step (files read, searches, commands, edits, with times), its result, the files and diff it changed, and the details (model, tokens, cost, fallbacks, reference check). Runs can be searched and older ones loaded; `#run-id` in the address opens a card.
- Worker adapters record a step-by-step timeline from the event stream (`ParsedRun.timeline`).
- Cards name a range review by 9-character hashes instead of 40.
- The skills tell the agent to start the dashboard and give you its address when workers run in the background.

## 0.6.5

### Models, costs and effort
- `pitroom models [worker] [--all] [--json]` lists what Codex (from its model cache), Claude Code (aliases) and OpenCode (`opencode models`) offer, the effort levels each model accepts, your costs and what your own runs used (runs, average tokens, reported dollars).
- Config `costs` (`{"codex:gpt-6-sol": 1, "codex:gpt-6.1-sol": 2}`): your relative cost per model. Pitroom cannot know vendor prices, so it does not guess them; `pitroom doctor` prints the cost of the models in use and notes a cheaper one you priced.
- `--effort LEVEL` for every worker (`model#level`: Codex effort, Claude Code `--effort`, OpenCode variant). The skills tell the agent to pick the cheapest model and the lowest effort that fits.
- Fix: a target that names only an effort (`codex:#low`) skipped the configured `models` default and ran the vendor's own default model. It now gets the configured model with that effort. A Codex or Claude Code worker with no pinned model gets a warning.

### More workers, free first
- Up to 20 workers run at once by default (`maxParallel`), 30 at most; before, the default was 4. The rest queue and the fallback chain absorbs free-tier rate limits.
- An optional `review` tier in `tiers` names who reviews a run (and needs no same-backend warning). The skills start on the `cheap` tier, OpenCode's free model, and raise a task only when it needs more; plans are written the same way.

### Project files
- `THIRD_PARTY_NOTICES.md` carries the MIT notice of superpowers, which the workflow skills are adapted from, and ships in the npm package; the README stays clean and links to it.
- `CODE_OF_CONDUCT.md`, issue forms (bug report, feature request), a pull request template and a contact-link page for security reports.
- `npm run bump -- patch|minor|major|X.Y.Z` moves the version in `package.json`, `package-lock.json` (which still said 0.1.0) and both plugin manifests together and adds a CHANGELOG heading; a test fails while any file disagrees or the new CHANGELOG heading still has its placeholder text.

### README
- The workflow and the architecture are SVG diagrams (they render on GitHub and on npm, unlike mermaid). The speed gain is stated with measured numbers: 470 s of worker time in 156 s of wall clock.
- Install commands per agent as copy-and-paste blocks (Claude Code, Codex, npm), with update and uninstall; diagrams for the workflow and for how a run flows; the free-first setup, `pitroom models`, costs and effort are explained; the hard-coded version line is gone (the badges show the real versions).

### Seeing Pitroom at work
- The card hook also reaches the agent (`additionalContext`), so the user hears which worker and model ran even where the host shows no hook messages. Runs that finished without a card are announced on the next `pitroom` command.
- `pitroom savings --models` lists workers and models with runs, tokens, cost and savings.

## 0.6.4

### Deleting is the user's call
- `pitroom apply` (and `apply -g`) refuses a patch that deletes files unless you pass `--allow-delete`; nothing of the patch is applied. The run report flags deletions with a warning, for isolated runs and for `-w` runs (undo: `pitroom revert`).
- Workers are told to delete a file only when the task explicitly asks for it, to list every deleted file, and to propose any other deletion under OPEN ISSUES instead of doing it.
- The skills (`using-pitroom`, `pitroom-implement`, `pitroom-driven-development`, `pitroom-crew`) make the primary agent the decider: it sets each worker's permissions from the task and the user's session (read, isolate or write mode, `--web`), decides whether a deletion is wanted and passes `--allow-delete` itself, asking the user only when the worker deleted something that was not asked for. A fixed floor (no git history changes, no `sudo`, no publishing, no secrets) stays in place.

## 0.6.3

### Skills
- `pitroom-debugging` no longer bundles `find-polluter.sh`, an executable that ran the project's tests in a loop (a directory scan flagged it as a security risk). The test-pollution hunt is now a written procedure: bisect the test files by hand, in an isolated copy, with the project's own test command.

## 0.6.2

### Directory listing
- The Codex manifest no longer names other assistants or platforms in its name, descriptions and keywords (the OpenAI directory flags them), and carries an app icon (`assets/logo.svg`, `assets/icon.svg`) and a `privacyPolicyURL`.
- `PRIVACY.md`: what Pitroom stores and what reaches a worker's model provider.

## 0.6.1

### Install
- The Claude Code and Codex marketplace now installs the published npm package (under 0.5 MB, no dependencies) instead of copying the whole repository: before, `claude plugin install` also copied `src/` and `test/` and ran `npm install` for the development tools (39 MB). One `.claude-plugin/marketplace.json` serves both agents.
- The README has an install table per agent: Claude Code plugin, Codex plugin (skills only, no session-start hook, the `pitroom` command comes from npm) and npm with `pitroom install`.

### Directory listing
- The Codex manifest carries the listing fields the public plugin directory asks for (short description, developer, capabilities, links) and no longer declares `hooks`, which the directory does not accept.
- `docs/releasing.md` lists the release steps and how to submit to the Anthropic and OpenAI directories.

## 0.6.0

### Workflow skills
Pitroom now ships a complete development workflow, adapted from [superpowers](https://github.com/obra/superpowers) so that its subagents are Pitroom workers (Credits in the README): `pitroom-brainstorming`, `pitroom-writing-plans`, `pitroom-driven-development`, `pitroom-worktrees`, `pitroom-review`, `pitroom-receiving-review`, `pitroom-finishing`, `pitroom-debugging`, `pitroom-tdd` and `pitroom-verification`, next to `pitroom-research`, `pitroom-implement` and `pitroom-crew`. `using-pitroom` is the bootstrap for all of them. `pitroom doctor` warns when superpowers is installed too.

### Plan execution
- `pitroom run -i --plan PLAN --step N`: the worker gets the implementer rules, the plan's context and Global Constraints and exactly one task; its `STATUS:` line (DONE, DONE_WITH_CONCERNS, NEEDS_CONTEXT, BLOCKED) is recorded. Runs join the plan's group.
- `pitroom review <run>`: a read-only reviewer, by default on another backend, reads one package (brief, report, diff with context) and returns SPEC and QUALITY verdicts. Reviewing a follow-up is a scoped re-review (previous findings, fix report, only the fix diff). `pitroom review --range A..B [--plan PLAN]` reviews a branch with the plan and the notes from execution.
- `pitroom plan status PLAN` rebuilds a plan's progress from the run records; `pitroom plan note PLAN "…"` records completions, deferred findings and rulings outside the repo.
- Config `tiers` (`{"cheap": "opencode", "standard": "codex", "capable": "claude"}`) and `--tier NAME`; plan tasks pick their tier with a `**Worker:**` line.

## 0.5.0

### New workers
- **Codex CLI** (`-W codex`, `codex:<model>`, `codex:<model>#<effort>`): `codex exec --json` with Codex's OS sandbox (`read-only` for read, `workspace-write` for write/isolate), approvals off, `~/.codex/config.toml` ignored (its MCP servers would run outside the sandbox), resume by session id, model read from the session's rollout file. Verified on real runs: read (sandbox refused a write), isolate + follow-up + apply.
- **Claude Code** (`-W claude`, `claude:haiku`…): `claude -p --output-format stream-json` with `--safe-mode --restricted --strict-mcp-config`, `--permission-mode dontAsk` and an explicit tool allowlist (`Read,Grep,Glob` for read; `+Edit,Write,Bash` with git/destructive commands disallowed for write), `.env`/key files denied, resume by session id, cost reported. `doctor` checks the login and warns about Opus-class defaults. Verified on real runs (`claude:haiku`): the read worker was granted exactly `Glob, Grep, Read` with no user MCP servers or plugins; isolate + follow-up in the same session + apply.
- Gemini CLI is recognised as "soon".
- Config `models`: a default model per worker (`{"codex": "gpt-6.1-sol", "claude": "claude-sonnet-5-5"}`) for targets that name none, including fallbacks; a model in the target or `-m` wins. `pitroom config` and `doctor` show it.
- Fallback chains cross backends (e.g. Claude Code logged out → OpenCode); a group can mix workers.

### Safety
- **Git guard layer 2** for every worker: git's own env config (`GIT_CONFIG_*`) installs a `reference-transaction` hook that refuses every ref update (commit, reset, branch/tag, stash, rebase, merge; `--no-verify` cannot skip it) and rewrites every push URL to an unreachable one. It holds where the PATH shim does not: login shells (Codex runs `zsh -lc`, macOS `path_helper` reorders PATH), absolute `/usr/bin/git`, scripts.

### Fixes
- Worker CLIs that are Node scripts (npm installs of Codex, OpenCode) run on Pitroom's own Node 18+, not whatever `env node` finds first on PATH.
- Run records from before pluggable workers no longer crash `pitroom ls`.

## 0.4.0

### OpenCode v2
- The OpenCode adapter targets OpenCode v2 (`doctor` fails on v1 with an upgrade hint).
- **Security fix:** every run uses `opencode run --standalone`. Without it, v2 attaches to the shared background service and the per-run permission profile and git guard would not apply to the worker. Asserted by the contract tests for every mode.
- Removed v1-only `--dir`; message passed last; `--log-level error`.
- Profiles: `shell` gets the same rules as `bash`; v2's `execute` tool (browser automation, OpenCode API) is denied; v2 scratch directories allowed.
- Parser: v2 events (no `tokens.total`, `{type, message, status}` errors, `Permission denied: <tool>`); default model from `debug config` sources; model of a run from `session export`.
- `403 FreeTierError` from OpenCode Zen free models counts as `auth`, so the fallback chain moves on.
- Workers run with `OPENCODE_DISABLE_AUTOUPDATE=1`.
- **Security fix:** v2 takes its workspace from `$PWD`, not the process cwd, so a worker could edit the directory pitroom was launched from instead of its isolated copy (or its `-d DIR`). Every worker now gets `PWD` set to its directory; the fake OpenCode used in tests reproduces the behaviour and the isolate tests fail without the fix.
- Real v2 streams recorded as contract-test fixtures.

### Crews (parallel workers)
- `pitroom crew [-i] -g NAME "task" …` starts several background workers as a group (`--task-file` with `---` separators).
- `pitroom watch [-g NAME] [--json]`: live table, or one JSON line per change (`queued`, `started`, `progress`, `fallback`, `done`…, `all-done`) for agents to follow.
- `pitroom wait` takes several runs or `-g NAME`, with `--any` and `--brief`; `status`, `ls`, `stop` and `apply` accept `-g NAME`. `apply -g` lands isolate patches in order and stops at the first conflict.
- Queue: at most `maxParallel` workers (default 4, `PITROOM_MAX_PARALLEL`) run at once; new state `queued`.
- Write lock: one `--write` run per repository; parallel changes use `--isolate`.

### Isolation
- `--isolate` now runs in a standalone repository that reads your objects through `alternates`, instead of a linked `git worktree`: nothing is written into your repository (no dangling commit, no worktree registration), and no worker CLI can map the copy back to your checkout. Removing it is deleting a folder.

### Skills and packaging
- The single skill became a pack: `using-pitroom` (when to delegate, which skill) plus `pitroom-research`, `pitroom-crew`, `pitroom-implement`, `pitroom-review`.
- Claude Code plugin (`.claude-plugin/`) with a SessionStart hook that injects `using-pitroom`; Codex plugin manifest (`.codex-plugin/`). `dist/` is committed so plugins work from a clone.
- `pitroom install` / `uninstall` replace `install-skill`: skills go to `~/.agents/skills` and `~/.claude/skills`, and a launcher to `~/.local/bin/pitroom` that picks a Node 18+ even when an older Node is first on PATH.
- `doctor` checks every skill, the launcher, and warns when the skills are installed both as links and as a plugin.

### Internals
- CLI split into `src/cli.ts`, `src/cli/args.ts`, `src/cli/commands.ts`.
- Reference verification: a range inside a named function counts for that function; identifiers between two references are not guessed.

## 0.3.0

- **Worker adapters**: the core (safety, snapshots, reference checks, receipts, fallback) no longer knows any particular CLI. Workers implement one `Backend` interface (`src/backends/types.ts`); OpenCode is the first adapter. Codex, Claude Code and Gemini CLI are designed for (see `docs/backends.md`) and will be added as adapters.
- **Targets** `backend[:model]` everywhere: `-W/--worker`, config `worker` and `fallback`, env `PITROOM_WORKER` / `PITROOM_FALLBACK`. Bare models still mean "the preferred worker's backend"; models containing `:` stay intact.
- Fallback chains may span backends; `--continue` stays on the backend that owns the session.
- Every worker runs through one process runner: closed stdin, git guard, recursion guard, timeouts.
- Adapter contract tests run automatically for every registered backend, against real recorded event streams.
- `doctor` shows the worker chain and how each worker enforces read-only runs.
- Breaking (pre-release): config `model`/`fallbackModels` → `worker`/`fallback`; `PITROOM_FALLBACK_MODELS` → `PITROOM_FALLBACK`; `PITROOM_OPENCODE` → `PITROOM_OPENCODE_BIN`.

## 0.2.0

- **Reference verification**: every `path:line` in the worker's answer is checked against disk (file exists, line/range in bounds, the named symbol is nearby) and summarised as `refs: N/M verified`.
- **Model fallback chain**: `fallbackModels` (config) / `PITROOM_FALLBACK_MODELS` (env); on "model not found", rate-limit, quota or provider-unavailable errors before any work was done, the run retries on the next model. `--no-fallback` disables it. Attempts are recorded and shown.
- **Git guard**: a `git` shim first on the worker's PATH blocks commit/push/reset/checkout/stash/clean/rebase/merge, index changes, ref deletion and similar, including through `sh -c`, `env`, scripts and aliases. Git never waits for a password, editor or pager.
- **Config file**: `~/.config/pitroom/config.json` (`model`, `fallbackModels`, `timeout`, `primary`, `price`, `link`, `web`) and `pitroom config` to show effective values and their source.
- **Web off by default**: `webfetch`/`websearch` need `--web`.
- `pitroom doctor` checks the config, the git guard and fallback models, and suggests free models from your own OpenCode catalogue.
- Runs that never reached a model are no longer counted in `pitroom savings`.

## 0.1.0

- First release: `pitroom run` in read / write / isolate modes, permission profiles injected per run, exact change tracking with revert/apply, background runs, receipts and `pitroom savings`, `pitroom doctor`, the `pitroom` skill.
