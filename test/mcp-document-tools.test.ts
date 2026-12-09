import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  findMatches,
  page,
  readRange,
  requireVersion,
} from '../packages/transport-mcp/document-tools.ts';

test('literal search uses UTF-16 source offsets and safe emoji boundaries', () => {
  const text = '😀 A.b 😀 a.B';
  const matches = findMatches(text, 'a.b', false);
  assert.deepEqual(
    matches.items.map((item) => item.from),
    [3, 10],
  );
  assert.deepEqual(
    matches.items.map((item) => item.text),
    ['A.b', 'a.B'],
  );
  assert.equal(findMatches('aXb', 'a.b', false).items.length, 0);
  const first = findMatches('a '.repeat(1000), 'a', true, { limit: 3 });
  assert.equal(first.items.length, 3);
  assert.equal(first.nextCursor, 5);
  assert.deepEqual(
    findMatches('a '.repeat(1000), 'a', true, { limit: 3, cursor: first.nextCursor }).items.map(
      (item) => item.from,
    ),
    [6, 8, 10],
  );
  assert.throws(() => readRange(text, 1, 2), { code: 'INVALID_RANGE' });
  assert.equal(readRange(text, 0, 2), '😀');
  assert.throws(() => requireVersion({ version: 2 }, 1), { code: 'VERSION_CONFLICT' });
});

test('pagination rejects changed snapshot and invalid cursors', () => {
  const first = page(['a', 'b'], { limit: 1 }, ['doc', 1, ['a', 'b']]);
  assert.deepEqual(first.items, ['a']);
  assert.deepEqual(
    page(['a', 'b'], { limit: 1, cursor: first.nextCursor }, ['doc', 1, ['a', 'b']]).items,
    ['b'],
  );
  assert.throws(() => page(['a', 'c'], { cursor: first.nextCursor }, ['doc', 1, ['a', 'c']]), {
    code: 'INVALID_CURSOR',
  });
  assert.throws(() => page([], { cursor: 'invalid' }, ['doc']), { code: 'INVALID_CURSOR' });
});
