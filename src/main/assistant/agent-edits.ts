import { ASSISTANT_CONVERSATION_ID, textLineChangeCounts, type AssistantProject, type TurnEditedFile } from '../../shared';
import {
  firstJournalWrites,
  listConversationTurnFiles,
  upsertConversationTurnFiles,
  type ConversationTurnFileRecord,
} from '../conversations-db';
import { finalizeTurnEdits } from '../turn-edits';

/**
 * What one run of an agent changed. Its journal is under the agent's own conversation and the run's id,
 * not under the assistant's turn: agents work in several projects at once, and outlive that turn.
 */
export interface AgentRunEdits {
  agentId: string;
  runId: string;
  project: AssistantProject | null;
  /** Folder of {@link project}. */
  root: string | null;
  /** Files that differ from before the run, as of the last look at the disk. */
  paths: ReadonlySet<string>;
  /** Grows with every run that ended; Infinity while it runs. */
  endedAs: number;
}

/** Compare what the run wrote with the disk as it is now. */
export async function refreshRunEdits(run: AgentRunEdits): Promise<void> {
  if (run.root) {
    const files = await finalizeTurnEdits(run.agentId, run.runId, run.root);
    run.paths = new Set(files.map((file) => file.relativePath));
  }
}

function unchanged(r: ConversationTurnFileRecord): boolean {
  return r.beforeExisted
    ? r.afterExists && r.beforeContent !== null && r.beforeContent === r.afterContent
    : !r.afterExists;
}

/** One record per file (`nameOf` gives a file its name): from before its first write to after the last run. */
function mergeRuns(
  runs: readonly AgentRunEdits[],
  nameOf: (run: AgentRunEdits, path: string) => string,
): ConversationTurnFileRecord[] {
  const byName = new Map<string, { record: ConversationTurnFileRecord; wroteAt: number; endedAs: number }[]>();
  for (const run of runs) {
    if (run.paths.size === 0) {
      continue;
    }
    const writes = firstJournalWrites(run.agentId, run.runId);
    for (const record of listConversationTurnFiles(run.agentId, run.runId)) {
      if (run.paths.has(record.relativePath)) {
        const name = nameOf(run, record.relativePath);
        const same = byName.get(name) ?? [];
        same.push({ record, wroteAt: writes.get(record.relativePath) ?? 0, endedAs: run.endedAs });
        byName.set(name, same);
      }
    }
  }
  return [...byName].flatMap(([relativePath, same]) => {
    const { record: first } = same.reduce((a, b) => (b.wroteAt < a.wroteAt ? b : a));
    const { record: last } = same.reduce((a, b) => (b.endedAs > a.endedAs ? b : a));
    if (same.length === 1) {
      return [{ ...first, relativePath }];
    }
    const merged: ConversationTurnFileRecord = {
      ...last,
      relativePath,
      op: !first.beforeExisted ? 'create' : !last.afterExists ? 'delete' : 'modify',
      beforeContent: first.beforeContent,
      beforeExisted: first.beforeExisted,
      ...textLineChangeCounts(first.beforeContent ?? '', last.afterContent ?? ''),
    };
    return unchanged(merged) ? [] : [merged];
  });
}

/** Everything the agent changed, over all its runs. */
export function agentFileRecords(runs: readonly AgentRunEdits[]): ConversationTurnFileRecord[] {
  return mergeRuns(runs, (_run, path) => path);
}

/**
 * Keep what the runs changed as changes of the assistant's turn that tells of them, as they are now.
 * Files of another project than the turn's are named with it, so the same path in two stays apart.
 */
export function keepEditsWithTurn(
  turnId: string,
  turnProjectId: string | null,
  runs: readonly AgentRunEdits[],
): TurnEditedFile[] {
  const records = mergeRuns(runs, (run, path) =>
    run.project && run.project.id !== turnProjectId ? `${run.project.name}/${path}` : path,
  );
  upsertConversationTurnFiles(
    records.map((r) => ({ ...r, conversationId: ASSISTANT_CONVERSATION_ID, userMessageId: turnId })),
  );
  return records.map(({ relativePath, op, additions, deletions, status }) => ({
    relativePath,
    op,
    additions,
    deletions,
    status,
  }));
}
