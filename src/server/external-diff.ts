import { redact, type Row } from './store.js';

// Resynchronize on nearby matching lines. Limit lookahead to keep unrelated
// drafts linear in size rather than constructing a quadratic LCS table.
function edits(before: string, after: string) {
  const a = before.match(/[^\n]*\n|[^\n]+$/g) || [];
  const b = after.match(/[^\n]*\n|[^\n]+$/g) || [];
  const rows: { prefix: string; line: string; i: number; j: number }[] = [];
  let i = 0,
    j = 0;
  const remove = () => rows.push({ prefix: '-', line: a[i], j, i: i++ });
  const add = () => rows.push({ prefix: '+', line: b[j], i, j: j++ });
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      rows.push({ prefix: ' ', line: a[i], i: i++, j: j++ });
      continue;
    }
    const positions = new Map<string, number>();
    let x = Math.min(i + 64, a.length),
      y = Math.min(j + 64, b.length);
    for (let k = x - 1; k >= i; k--) positions.set(a[k], k);
    for (let k = j; k < Math.min(j + 64, b.length); k++) {
      const p = positions.get(b[k]);
      if (p !== undefined && p + k < x + y) {
        x = p;
        y = k;
      }
    }
    while (i < x) remove();
    while (j < y) add();
  }
  while (i < a.length) remove();
  while (j < b.length) add();
  return rows;
}

function unified(from: Row | null, to: Row | null) {
  const rows = edits(redact(from?.content || ''), redact(to?.content || ''));
  const output = [`--- a/v${from?.version ?? 0}\n+++ b/v${to?.version ?? 0}\n`];
  const range = (start: number, n: number) => `${start + (n ? 1 : 0)},${n}`;
  for (let k = 0; k < rows.length;) {
    if (rows[k].prefix === ' ') {
      k++;
      continue;
    }
    const start = Math.max(0, k - 3);
    let end = Math.min(rows.length, k + 4);
    for (k++; k < Math.min(rows.length, end + 3); k++) if (rows[k].prefix !== ' ') end = Math.min(rows.length, k + 4);
    const hunk = rows.slice(start, end);
    const left = range(rows[start].i, hunk.filter((r) => r.prefix !== '+').length);
    const right = range(rows[start].j, hunk.filter((r) => r.prefix !== '-').length);
    output.push(`@@ -${left} +${right} @@\n`);
    for (const { prefix, line } of hunk)
      output.push(prefix + line + (line.endsWith('\n') ? '' : '\n\\ No newline at end of file\n'));
  }
  const bytes = Buffer.from(output.length === 1 ? '' : output.join(''));
  let limit = 256 * 1024;
  while ((bytes[limit] & 0xc0) === 0x80) limit--;
  return { unifiedDiff: bytes.subarray(0, limit).toString(), truncated: bytes.length > limit };
}
function metadata(c: Row | null) {
  if (!c) return null;
  const { id, version, digest, contractVersion, checkoutPaths, notes, created } = c;
  return redact({ id, version, digest, contractVersion, checkoutPaths, notes, created });
}
export function diffConnections(from: Row | null, to: Row | null) {
  const a: string[] = from?.checkoutPaths || [],
    b: string[] = to?.checkoutPaths || [];
  const contentChanged = from?.content !== to?.content,
    notesChanged = from?.notes !== to?.notes,
    contractVersionChanged = from?.contractVersion !== to?.contractVersion;
  return {
    from: metadata(from),
    to: metadata(to),
    contentChanged,
    notesChanged,
    contractVersionChanged,
    hasChanges: contentChanged || notesChanged || contractVersionChanged || JSON.stringify(a) !== JSON.stringify(b),
    checkoutPathsAdded: redact(b.filter((p) => !a.includes(p))),
    checkoutPathsRemoved: redact(a.filter((p) => !b.includes(p))),
    ...unified(from, to)
  };
}
