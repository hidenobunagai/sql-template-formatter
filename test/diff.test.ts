import { describe, expect, test } from 'bun:test';
import { unifiedDiff } from '../src/diff';

const lines = (...items: Array<string | number>) => items.map((item) => `${item}\n`).join('');
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** Rebuild the new text from the old one and the diff, checking every old line. */
function applyDiff(before: string, diff: string): string {
  const source = before.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const body = (diff.match(/[^\n]*\n/g) ?? []).slice(2);
  const result: string[] = [];
  let position = 0;
  body.forEach((row, index) => {
    if (row.startsWith('\\')) return;
    const header = row.match(/^@@ -(\d+)(?:,(\d+))? /);
    if (header) {
      const start = header[2] === '0' ? Number(header[1]) : Number(header[1]) - 1;
      while (position < start) result.push(source[position++]);
      return;
    }
    const line = body[index + 1]?.startsWith('\\') ? row.slice(1, -1) : row.slice(1);
    if (row[0] !== '+') expect(source[position++]).toBe(line);
    if (row[0] !== '-') result.push(line);
  });
  return [...result, ...source.slice(position)].join('');
}

describe('unifiedDiff', () => {
  test('returns an empty string for equal texts', () => {
    expect(unifiedDiff('q.sql', 'a\n', 'a\n')).toBe('');
  });

  test('shows a change with three lines of context', () => {
    const before = lines(...range(1, 10));
    expect(unifiedDiff('q.sql', before, before.replace('5\n', 'five\n'))).toBe(
      lines('--- q.sql', '+++ q.sql', '@@ -2,7 +2,7 @@', ' 2', ' 3', ' 4', '-5', '+five', ' 6', ' 7', ' 8')
    );
  });

  test('splits distant changes into hunks and merges close ones', () => {
    const headers = (diff: string) => diff.match(/^@@.*@@$/gm);
    const before = lines(...range(1, 30));
    const distant = before.replace('5\n', 'x\nx\n').replace('\n25\n', '\ny\n');
    expect(headers(unifiedDiff('q.sql', before, distant))).toEqual(['@@ -2,7 +2,8 @@', '@@ -22,7 +23,7 @@']);
    // Six unchanged lines in between: the contexts touch, so it is one hunk.
    const close = before.replace('5\n', 'x\n').replace('\n12\n', '\ny\n');
    expect(headers(unifiedDiff('q.sql', before, close))).toEqual(['@@ -2,14 +2,14 @@']);
  });

  test('marks a missing final newline on the side that lacks it', () => {
    expect(unifiedDiff('q.sql', 'a', 'a\n')).toBe(
      lines('--- q.sql', '+++ q.sql', '@@ -1 +1 @@', '-a', '\\ No newline at end of file', '+a')
    );
  });

  test('uses line 0 for an empty side', () => {
    expect(unifiedDiff('q.sql', '', 'a\nb\n')).toContain('@@ -0,0 +1,2 @@');
    expect(unifiedDiff('q.sql', 'a\nb\n', '')).toContain('@@ -1,2 +0,0 @@');
  });

  test('ends a name containing a space with a tab, like git', () => {
    expect(unifiedDiff('my query.sql', 'a\n', 'b\n')).toStartWith('--- my query.sql\t\n+++ my query.sql\t\n');
  });

  test('stays correct when the texts are too different for a minimal diff', () => {
    // Same few lines in unrelated orders, so none can be ruled out up front.
    let seed = 1;
    const next = () => (seed = (seed * 48271) % 2147483647) % 40;
    const text = () => lines(...Array.from({ length: 4000 }, next));
    const before = text();
    const after = text();
    expect(applyDiff(before, unifiedDiff('q.sql', before, after))).toBe(after);
  });

  test('describes the change exactly for many small texts', () => {
    let seed = 7;
    const next = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let round = 0; round < 300; round++) {
      const text = () => {
        const body = lines(...Array.from({ length: next(25) }, () => next(5)));
        return next(3) === 0 ? body.slice(0, -1) : body;
      };
      const before = text();
      const after = text();
      expect(applyDiff(before, unifiedDiff('q.sql', before, after))).toBe(after);
    }
  });
});
