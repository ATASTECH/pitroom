// Claude Code's Stop hook (`pitroom hook-stop`): before the agent ends its turn, what it left in Pitroom. Runs of this
// session that are still going (their answers are not in yet) and isolated changes it neither applied nor discarded
// (they never reach the tree by themselves). Each run is mentioned once per reason, so a turn that leaves one on
// purpose is not held up again; the agent decides what to do, and may simply tell the user.
import fs from 'node:fs';
import { type RunMeta, freshMeta, isActive, listRunIds, readMeta, runFile } from './store.js';

/** How many of the newest runs are looked at: a session's runs are among the recent ones. */
const RECENT = 200;

interface StopInput {
  session_id?: string;
  stop_hook_active?: boolean;
  background_tasks?: { type?: string; command?: string; description?: string; server?: string }[];
}

type Reason = 'going' | 'patch';

/** A change of an isolated run that is still waiting for the agent's decision. */
const waitingPatch = (m: RunMeta): boolean =>
  m.mode === 'isolate' && m.state === 'done' && !!m.changes?.length && !m.applied && !m.discarded && !m.reviewOf && !m.auditOf;

/** Already mentioned for this reason (the marker file holds the reasons, one per line). */
function mentioned(id: string, reason: Reason): boolean {
  try {
    return fs.readFileSync(runFile(id, 'stop-reminded'), 'utf8').split('\n').includes(reason);
  } catch {
    return false;
  }
}

function mark(id: string, reason: Reason): void {
  try {
    fs.appendFileSync(runFile(id, 'stop-reminded'), `${reason}\n`);
  } catch {
    // the record went away: nothing to mark
  }
}

/** The reminder for the agent, or '' when this session left nothing new behind. */
export function stopReminder(input: string): string {
  const event = JSON.parse(input) as StopInput;
  const session = event.session_id;
  // a turn a stop hook already continued: never hold it up again (Claude Code's own advice)
  if (!session || event.stop_hook_active) return '';
  // the agent already waits for Pitroom in the background (a `pitroom wait` shell, an MCP task): it will hear of the end
  const waiting = (event.background_tasks ?? []).some((t) => t.server === 'pitroom' || /\bpitroom\b/.test(`${t.command ?? ''} ${t.description ?? ''}`));
  const going: RunMeta[] = [];
  const patches: RunMeta[] = [];
  const runs: RunMeta[] = [];
  for (const id of listRunIds().slice(-RECENT)) {
    try {
      runs.push(readMeta(id));
    } catch {
      // a record being written right now
    }
  }
  // a follow-up in the same isolated copy carries the whole patch: only the last of the chain waits for a decision
  const followedUp = new Set(runs.map((m) => m.parent).filter(Boolean));
  for (const m of runs) {
    const id = m.id;
    if (m.agentSession !== session) continue;
    // a record that says running whose process died is read again (it is then failed or stopped)
    if (isActive(m.state) && isActive(freshMeta(id).state)) {
      if (!waiting && !mentioned(id, 'going')) going.push(m);
    } else if (waitingPatch(m) && !followedUp.has(id) && !mentioned(id, 'patch')) patches.push(m);
  }
  if (!going.length && !patches.length) return '';
  const lines = ['Pitroom, before you end the turn:'];
  if (going.length) {
    const ids = going.map((m) => m.id);
    lines.push(
      `- ${ids.length === 1 ? 'A run is' : `${ids.length} runs are`} still going: ${ids.join(', ')}. Their answers are not in yet. Wait for them (\`pitroom wait ${ids.join(' ')}\`, or pitroom_wait) if your answer needs them; otherwise tell the user they are running and how to collect them.`,
    );
  }
  for (const m of patches) {
    const n = m.changes!.length;
    lines.push(
      `- The isolated change of run ${m.id} (${n} file${n === 1 ? '' : 's'}) is neither applied nor discarded, and it does not reach the tree by itself. Review it (\`pitroom review ${m.id}\`), then apply or discard it, or tell the user it is waiting.`,
    );
  }
  lines.push('This is said once per run. If you already dealt with it, or chose to leave it, end the turn as you meant to.');
  for (const m of going) mark(m.id, 'going');
  for (const m of patches) mark(m.id, 'patch');
  return lines.join('\n');
}
