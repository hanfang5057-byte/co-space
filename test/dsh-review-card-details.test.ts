import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReviewCardDetails } from '../adapters/dsh/review-card-details.ts';

test('review card details accept the canonical Host payload', () => {
  assert.deepEqual(
    parseReviewCardDetails({
      docId: 'doc-1',
      suggestionIds: ['s1', 's2'],
      summary: '2 changes',
    }),
    { docId: 'doc-1', suggestionIds: ['s1', 's2'], summary: '2 changes' },
  );
});

test('review card details reject malformed legacy and extra-field payloads', () => {
  for (const invalid of [
    null,
    [],
    'doc-1',
    {},
    { docId: '', suggestionIds: ['s1'] },
    { docId: 'd'.repeat(201), suggestionIds: ['s1'] },
    { docId: 'doc-1', suggestionIds: [] },
    { docId: 'doc-1', suggestionIds: ['s1', 's1'] },
    { docId: 'doc-1', suggestionIds: [1] },
    { docId: 'doc-1', suggestionIds: ['s1'], extra: true },
    { docId: 'doc-1', suggestionIds: Array.from({ length: 51 }, (_, index) => `s${index}`) },
    { docId: 'doc-1', suggestionIds: ['s1'], summary: 7 },
    { docId: 'doc-1', suggestionIds: ['s1'], summary: 's'.repeat(501) },
  ]) {
    assert.equal(parseReviewCardDetails(invalid), null, `must reject ${JSON.stringify(invalid)}`);
  }
});
