import type * as Monaco from 'monaco-editor';

export interface MonacoDiffSummary {
  hunkCount: number;
  additions: number;
  deletions: number;
}

/** Compute hunk count and line-level additions/deletions from Monaco diff line changes. */
export function summarizeMonacoLineChanges(
  changes: readonly Monaco.editor.IChange[] | null | undefined,
): MonacoDiffSummary {
  if (!changes || changes.length === 0) {
    return { hunkCount: 0, additions: 0, deletions: 0 };
  }
  let additions = 0;
  let deletions = 0;
  for (const c of changes) {
    if (c.modifiedEndLineNumber > 0) {
      additions += Math.max(0, c.modifiedEndLineNumber - c.modifiedStartLineNumber + 1);
    }
    if (c.originalEndLineNumber > 0) {
      deletions += Math.max(0, c.originalEndLineNumber - c.originalStartLineNumber + 1);
    }
  }
  return { hunkCount: changes.length, additions, deletions };
}

/**
 * 1-based index of the hunk containing `modifiedLine`, or `null` when the cursor
 * sits outside every change. Matches Monaco's `toLineChanges` / `_goTo` line mapping,
 * including pure deletions (where `modifiedEndLineNumber === 0` and the cursor lands
 * on `modifiedStartLineNumber + 1`, clamped to the modified model's line count).
 */
export function activeDiffHunkIndex(
  changes: readonly Monaco.editor.IChange[] | null | undefined,
  modifiedLine: number | null | undefined,
  modifiedLineCount?: number,
): number | null {
  if (!changes || changes.length === 0 || !modifiedLine || modifiedLine < 1) {
    return null;
  }
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const isPureDeletion = c.modifiedEndLineNumber === 0;
    const rawStart = isPureDeletion ? c.modifiedStartLineNumber + 1 : c.modifiedStartLineNumber;
    const start =
      modifiedLineCount && modifiedLineCount > 0 ? Math.min(rawStart, modifiedLineCount) : rawStart;
    const end = isPureDeletion ? start : c.modifiedEndLineNumber;
    if (modifiedLine >= start && modifiedLine <= end) {
      return i + 1;
    }
  }
  return null;
}
