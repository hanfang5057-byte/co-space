import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isCoSpaceId } from '@cospace/id';
import { createReviewId } from '../src/id.ts';

test('kernel IDs use the shared compact CoSpace ID format', () => {
  const ids = Array.from({ length: 100 }, createReviewId);
  assert.equal(new Set(ids).size, ids.length);
  for (const id of ids) assert.equal(isCoSpaceId(id), true);
});
