// Asking the user, not the agent (MCP elicitation, the multi round-trip way of protocol 2026-07-28): a patch that deletes
// files is applied only when the user says so. Without `allowDelete`, `pitroom_apply` on such a patch answers a client
// that can ask with an `input_required` result: the files, and a question with no fields, so that the client's Accept is
// the yes and Decline the no (a checkbox under an Accept button was read as a yes that said no). The client asks the
// user and calls again with the answer; only Accept applies the deletions. A no, a dismissed question, or a client that cannot
// ask (a headless one answers "cancel") leaves the tree as it was, as before.
//
// The question is tied to what it showed: `requestState` is a digest of the runs and the files, and an answer to a
// question about other files (a run joined the group, the patch changed) is not taken; the question is asked again.
import crypto from 'node:crypto';
import { groupIds } from '../core/group.js';
import { type RunMeta, freshMeta, resolveRun } from '../core/store.js';
import { type Ctx, type Json, type ToolResult, pit, asResult } from './mcp-support.js';

const KEY = 'confirmDelete';
const SHOWN = 10;

/** The isolated runs an apply would land, in order (as `pitroom apply` picks them). */
function pending(run: string | undefined, group: string | undefined): RunMeta[] {
  if (group) {
    return groupIds(group)
      .map((id) => freshMeta(id))
      .filter((m) => m.mode === 'isolate' && m.state === 'done' && m.changes?.length && !m.applied && !m.discarded);
  }
  const m = freshMeta(resolveRun(run));
  return m.mode === 'isolate' && !m.applied && m.changes?.length ? [m] : [];
}

const deletions = (runs: RunMeta[]) => runs.flatMap((m) => (m.changes ?? []).filter((c) => c.status === 'D').map((c) => ({ run: m.id, path: c.path })));

const digest = (runs: RunMeta[], files: { run: string; path: string }[]) =>
  `apply-delete:${crypto.createHash('sha256').update(JSON.stringify([runs.map((m) => m.id), files])).digest('hex').slice(0, 32)}`;

function question(runs: RunMeta[], files: { run: string; path: string }[]): ToolResult {
  const list = files.slice(0, SHOWN).map((f) => `  ${f.path}`).join('\n') + (files.length > SHOWN ? `\n  … and ${files.length - SHOWN} more` : '');
  const n = `${files.length} file${files.length === 1 ? '' : 's'}`;
  // the first line is what a terminal shows whole: short
  const head = runs.length === 1 ? `Apply run ${runs[0]!.id}? It deletes ${n}:` : `Apply the ${runs.length} runs of the group? They delete ${n}:`;
  const task = runs.length === 1 ? `\n\nThe run's task: "${runs[0]!.task.slice(0, 120)}"` : '';
  const message = `${head}\n${list}${task}\n\nAccept applies the change with these deletions; Decline leaves your tree as it is.`;
  return {
    text: '',
    input: {
      state: digest(runs, files),
      requests: {
        [KEY]: {
          method: 'elicitation/create',
          params: {
            mode: 'form',
            message,
            requestedSchema: { type: 'object', properties: {} },
          },
        },
      },
    },
  };
}

/**
 * `pitroom_apply` without `allowDelete`, for a client that can ask the user. Undefined when there is nothing to ask
 * (no deletions, a run that cannot be read): the caller then applies as before, and the CLI refuses deletions itself.
 */
export async function applyWithConsent(run: string | undefined, group: string | undefined, ctx: Ctx): Promise<ToolResult | undefined> {
  let runs: RunMeta[];
  try {
    runs = pending(run, group);
  } catch {
    return undefined; // the CLI says what is wrong with the run
  }
  const files = deletions(runs);
  if (!files.length) return undefined;
  const answer = ctx.input?.responses?.[KEY] as Json | undefined;
  // no answer yet, or an answer to a question about other files: ask (again)
  if (!answer || ctx.input?.state !== digest(runs, files)) return question(runs, files);
  if (answer.action !== 'accept') {
    const why = answer.action === 'decline' ? 'declined' : 'dismissed the question (or the client could not show it)';
    return { text: `Nothing was applied: the user ${why}. The change deletes ${files.length} file${files.length === 1 ? '' : 's'}; leave it, discard it, or continue the run without the deletions.`, isError: true };
  }
  // yes: exactly the runs the user saw, one by one, stopping at the first that does not apply
  const out: string[] = [];
  for (const m of runs) {
    const r = await pit(['apply', m.id, '--allow-delete'], 120_000, ctx.signal);
    const res = asResult(r);
    out.push(res.text);
    if (r.code !== 0) {
      const rest = runs.slice(runs.indexOf(m) + 1).map((x) => x.id);
      if (rest.length) out.push(`not applied yet: ${rest.join(' ')}`);
      return { text: out.join('\n'), isError: true };
    }
  }
  return { text: `The user allowed the deletions.\n${out.join('\n')}` };
}
