import { condenseToolTrailText, type AssistantShown, type TurnEditedFile } from '../../shared';

/** A reply longer than this, or of more than one line, does not fit the assistant's one-line row. */
const ONE_LINE_CHARS = 140;
const TITLE_CHARS = 60;

/** The reply's first heading or sentence, without its markdown. */
function replyTitle(markdown: string): string {
  const line =
    markdown
      .split('\n')
      .map((l) => l.replace(/^[\s#>*+-]+|[*_`]/g, '').trim())
      .find(Boolean) ?? '';
  return condenseToolTrailText(line.split(/(?<=[.!?:])\s/)[0] ?? '', TITLE_CHARS).replace(/[.:]$/, '') || 'Reply';
}

/** What a finished turn left to look at: a long reply, then the files it changed. */
export function shownForTurn(turnId: string, reply: string, editedFiles: readonly TurnEditedFile[]): AssistantShown[] {
  const shown: AssistantShown[] = [];
  const markdown = reply.trim();
  // A list or code block takes more than one line, so the line break covers both.
  if (markdown.length > ONE_LINE_CHARS || markdown.includes('\n')) {
    shown.push({ kind: 'reply', id: `${turnId}:reply`, title: replyTitle(markdown), turnId, markdown });
  }
  const files = editedFiles
    .filter((f) => f.status === 'kept')
    .map(({ relativePath, additions, deletions }) => ({ relativePath, additions, deletions }));
  if (files.length > 0) {
    const only = files.length === 1 ? files[0]!.relativePath.split('/').pop() : '';
    shown.push({
      kind: 'edits',
      id: `${turnId}:edits`,
      title: only ? `Changed ${only}` : `Changed ${files.length} files`,
      turnId,
      files,
    });
  }
  return shown;
}
