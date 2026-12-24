/** Lines of unchanged text around each change. */
const CONTEXT = 3;
/** Above this many LCS cells the changed middle is shown as removed, then added. */
const MAX_LCS_CELLS = 4_000_000;
/** Rows sent to the window; the rest is summed up in the marker `parseEditDiff` knows. */
const MAX_ROWS = 4000;

type Row = { mark: ' ' | '-' | '+'; text: string };

function splitLines(text: string): string[] {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  if (lines[lines.length - 1] === '') {
    lines.pop();
  }
  return lines;
}

function diffRows(a: string[], b: string[]): Row[] {
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) {
    start++;
  }
  let endA = a.length;
  let endB = b.length;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const n = endA - start;
  const m = endB - start;
  const rows: Row[] = a.slice(0, start).map((text) => ({ mark: ' ', text }));
  let i = 0;
  let j = 0;
  if (n * m <= MAX_LCS_CELLS) {
    // lcs[i][j]: longest common run of a[i..] and b[j..], so walking forward finds the edit script.
    const width = m + 1;
    const lcs = new Uint32Array((n + 1) * width);
    for (let x = n - 1; x >= 0; x--) {
      for (let y = m - 1; y >= 0; y--) {
        lcs[x * width + y] =
          a[start + x] === b[start + y]
            ? lcs[(x + 1) * width + y + 1]! + 1
            : Math.max(lcs[(x + 1) * width + y]!, lcs[x * width + y + 1]!);
      }
    }
    while (i < n && j < m) {
      if (a[start + i] === b[start + j]) {
        rows.push({ mark: ' ', text: a[start + i]! });
        i++;
        j++;
      } else if (lcs[(i + 1) * width + j]! >= lcs[i * width + j + 1]!) {
        rows.push({ mark: '-', text: a[start + i++]! });
      } else {
        rows.push({ mark: '+', text: b[start + j++]! });
      }
    }
  }
  while (i < n) {
    rows.push({ mark: '-', text: a[start + i++]! });
  }
  while (j < m) {
    rows.push({ mark: '+', text: b[start + j++]! });
  }
  for (const text of a.slice(endA)) {
    rows.push({ mark: ' ', text });
  }
  return rows;
}

/** Unified diff of one file between two texts; empty when they do not differ. */
export function unifiedDiff(
  relativePath: string,
  before: string,
  after: string,
  opts: { existed: boolean; exists: boolean } = { existed: true, exists: true },
): string {
  const rows = diffRows(splitLines(before), splitLines(after));
  const changed = rows.flatMap((row, i) => (row.mark === ' ' ? [] : [i]));
  if (changed.length === 0) {
    return '';
  }
  const hunks: { from: number; to: number }[] = [];
  for (const i of changed) {
    const last = hunks[hunks.length - 1];
    if (last && i - CONTEXT <= last.to) {
      last.to = Math.min(rows.length, i + CONTEXT + 1);
    } else {
      hunks.push({ from: Math.max(0, i - CONTEXT), to: Math.min(rows.length, i + CONTEXT + 1) });
    }
  }
  const out = [opts.existed ? `--- a/${relativePath}` : '--- /dev/null', opts.exists ? `+++ b/${relativePath}` : '+++ /dev/null'];
  let oldNo = 1;
  let newNo = 1;
  let at = 0;
  let sent = 0;
  const cut = { rows: 0, additions: 0, deletions: 0 };
  for (const { from, to } of hunks) {
    for (; at < from; at++) {
      oldNo++;
      newNo++;
    }
    const slice = rows.slice(from, to);
    const oldCount = slice.filter((r) => r.mark !== '+').length;
    const newCount = slice.filter((r) => r.mark !== '-').length;
    if (sent < MAX_ROWS) {
      // An empty side counts from the line before it (0 at the top of the file).
      out.push(`@@ -${oldCount ? oldNo : oldNo - 1},${oldCount} +${newCount ? newNo : newNo - 1},${newCount} @@`);
    }
    for (const row of slice) {
      if (sent < MAX_ROWS) {
        out.push(row.mark + row.text);
        sent++;
      } else {
        cut.rows++;
        cut.additions += row.mark === '+' ? 1 : 0;
        cut.deletions += row.mark === '-' ? 1 : 0;
      }
    }
    oldNo += oldCount;
    newNo += newCount;
    at = to;
  }
  if (cut.rows > 0) {
    out.push(`\\ Diff cut: ${cut.rows} more lines (+${cut.additions} -${cut.deletions})`);
  }
  return `${out.join('\n')}\n`;
}
