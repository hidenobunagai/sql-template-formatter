/**
 * Minimal unified diff between two texts, for the CLI's `--check --diff`.
 *
 * Hand-written so the bundled CLI gains no dependency. The output follows the
 * format of `diff -u` / `git diff`, so it can be piped to `patch` or a pager.
 */

const CONTEXT = 3;

/**
 * Edit distance at which the search for a minimal diff is abandoned. Myers'
 * algorithm takes O(D^2) time and memory, so two large unrelated texts would
 * stall a CI run; past this point the rest is shown as one replaced block,
 * which is still a correct diff, just not the shortest one.
 */
const MAX_EDIT_DISTANCE = 1000;

type Edit = { op: ' ' | '-' | '+'; line: string };

/** Lines keep their terminator, so `a` and `a\n` compare as different. */
function splitLines(text: string): string[] {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

/** Index pairs of a longest common subsequence of `a` and `b` (Myers, 1986). */
function commonPairs(a: string[], b: string[]): Array<[number, number]> {
  // furthest.get(k) is the largest x reached on diagonal k = x - y.
  let furthest = new Map<number, number>([[1, 0]]);
  const trace: Array<Map<number, number>> = [];
  const limit = Math.min(a.length + b.length, MAX_EDIT_DISTANCE);
  const goesDown = (v: Map<number, number>, k: number, d: number): boolean =>
    k === -d || (k !== d && v.get(k - 1)! < v.get(k + 1)!);

  for (let d = 0; d <= limit; d++) {
    trace.push(furthest);
    const next = new Map<number, number>();
    for (let k = -d; k <= d; k += 2) {
      let x = goesDown(furthest, k, d) ? furthest.get(k + 1)! : furthest.get(k - 1)! + 1;
      while (x < a.length && x - k < b.length && a[x] === b[x - k]) x++;
      next.set(k, x);
      if (x >= a.length && x - k >= b.length) {
        return backtrack(d);
      }
    }
    furthest = next;
  }
  return [];

  function backtrack(distance: number): Array<[number, number]> {
    const pairs: Array<[number, number]> = [];
    let x = a.length;
    let y = b.length;
    for (let d = distance; d >= 0; d--) {
      const v = trace[d];
      const k = x - y;
      const down = goesDown(v, k, d);
      const previousX = v.get(down ? k + 1 : k - 1)!;
      const startX = down ? previousX : previousX + 1;
      while (x > startX) pairs.push([--x, --y]);
      x = previousX;
      y = previousX - (down ? k + 1 : k - 1);
    }
    return pairs.reverse();
  }
}

/** The edit script turning `a` into `b`; deletions precede insertions. */
function editScript(a: string[], b: string[]): Edit[] {
  // Formatting often rewrites nearly every line. A line found on one side only
  // can never match, so dropping those first keeps the search small.
  const inA = new Set(a);
  const inB = new Set(b);
  const sharedA = a.flatMap((line, i) => (inB.has(line) ? [i] : []));
  const sharedB = b.flatMap((line, i) => (inA.has(line) ? [i] : []));
  const pairs = commonPairs(
    sharedA.map((i) => a[i]),
    sharedB.map((i) => b[i])
  ).map(([i, j]): [number, number] => [sharedA[i], sharedB[j]]);

  const edits: Edit[] = [];
  let i = 0;
  let j = 0;
  for (const [nextI, nextJ] of [...pairs, [a.length, b.length]]) {
    while (i < nextI) edits.push({ op: '-', line: a[i++] });
    while (j < nextJ) edits.push({ op: '+', line: b[j++] });
    if (i < a.length && j < b.length) {
      edits.push({ op: ' ', line: a[i] });
      i++;
      j++;
    }
  }
  return edits;
}

/** `start,count` of a hunk header; an empty range points at the line before it. */
function formatRange(linesBefore: number, count: number): string {
  if (count === 1) return `${linesBefore + 1}`;
  return `${count === 0 ? linesBefore : linesBefore + 1},${count}`;
}

/**
 * Unified diff from `before` to `after`, or an empty string when they are
 * equal. `label` names the file in both header lines.
 */
export function unifiedDiff(label: string, before: string, after: string): string {
  if (before === after) return '';
  const edits = editScript(splitLines(before), splitLines(after));

  // Group changes whose context lines would touch or overlap into one hunk.
  const hunks: Array<{ start: number; end: number }> = [];
  edits.forEach((edit, index) => {
    if (edit.op === ' ') return;
    const start = Math.max(0, index - CONTEXT);
    const end = Math.min(edits.length, index + CONTEXT + 1);
    const last = hunks[hunks.length - 1];
    if (last !== undefined && start <= last.end) {
      last.end = end;
    } else {
      hunks.push({ start, end });
    }
  });

  // Like git, end a name containing whitespace with a tab: `patch` would
  // otherwise read the name only up to the first space.
  const name = /\s/.test(label) ? `${label}\t` : label;
  let result = `--- ${name}\n+++ ${name}\n`;
  let position = 0;
  let beforeLine = 0;
  let afterLine = 0;
  for (const { start, end } of hunks) {
    // Only unchanged lines lie between two hunks.
    beforeLine += start - position;
    afterLine += start - position;
    const hunk = edits.slice(start, end);
    const beforeCount = hunk.filter((edit) => edit.op !== '+').length;
    const afterCount = hunk.filter((edit) => edit.op !== '-').length;
    result += `@@ -${formatRange(beforeLine, beforeCount)} +${formatRange(afterLine, afterCount)} @@\n`;
    for (const { op, line } of hunk) {
      result += op + (line.endsWith('\n') ? line : `${line}\n\\ No newline at end of file\n`);
    }
    beforeLine += beforeCount;
    afterLine += afterCount;
    position = end;
  }
  return result;
}
