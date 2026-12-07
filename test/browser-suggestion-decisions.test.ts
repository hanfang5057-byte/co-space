import test from 'node:test';
import assert from 'node:assert/strict';
import { applySuggestionDecision } from '../packages/review-core/index.ts';
import type { Suggestion } from '../packages/review-core/src/model.ts';

let nextOrder = 0;
const doc = (suggestions: Suggestion[]) => ({
  id: 'doc',
  version: 0,
  content: 'alpha beta gamma',
  suggestions,
});
const suggestion = (
  id: string,
  from: number,
  to: number,
  expected: string,
  replacement: string,
): Suggestion => ({
  id,
  from,
  to,
  expected,
  replacement,
  baseVersion: 0,
  order: ++nextOrder,
  status: 'pending',
});

test('accepting an earlier proposal rebases a later non-overlapping proposal', () => {
  const document = doc([
    suggestion('first', 0, 5, 'alpha', 'a much longer alpha'),
    suggestion('second', 6, 10, 'beta', 'BETA'),
  ]);
  assert.equal(
    applySuggestionDecision(document, { suggestionId: 'first', decision: 'accept' }).status,
    'accepted',
  );
  assert.equal(document.suggestions[1]!.from, 'a much longer alpha'.length + 1);
  assert.equal(document.suggestions[1]!.baseVersion, 1);
  assert.equal(
    applySuggestionDecision(document, { suggestionId: 'second', decision: 'accept' }).status,
    'accepted',
  );
  assert.equal(document.content, 'a much longer alpha BETA gamma');
  assert.equal(
    applySuggestionDecision(document, { suggestionId: 'second', decision: 'accept' }).status,
    'already_decided',
  );
});

test('acceptance order does not change same-point insertion order', () => {
  const document = {
    id: 'doc',
    version: 0,
    content: 'ab',
    suggestions: [suggestion('first', 1, 1, '', 'B'), suggestion('second', 1, 1, '', 'C')],
  };
  assert.equal(
    applySuggestionDecision(document, { suggestionId: 'second', decision: 'accept' }).status,
    'accepted',
  );
  assert.equal(
    applySuggestionDecision(document, { suggestionId: 'first', decision: 'accept' }).status,
    'accepted',
  );
  assert.equal(document.content, 'aBCb');
});

test('overlapping and stale suggestions become conflicted without throwing or changing text', () => {
  const document = {
    id: 'doc',
    version: 2,
    content: 'changed text',
    suggestions: [suggestion('stale', 0, 5, 'alpha', 'ALPHA')],
  };
  assert.deepEqual(
    applySuggestionDecision(document, { suggestionId: 'stale', decision: 'accept' }),
    { id: 'stale', status: 'conflicted', version: 2 },
  );
  assert.equal(document.suggestions[0]!.status, 'conflicted');
  assert.equal(document.content, 'changed text');

  const overlapping = {
    id: 'doc',
    version: 0,
    content: 'alpha beta',
    suggestions: [suggestion('first', 2, 2, '', 'X'), suggestion('second', 0, 5, 'alpha', 'ALPHA')],
  };
  assert.equal(
    applySuggestionDecision(overlapping, { suggestionId: 'first', decision: 'accept' }).status,
    'accepted',
  );
  assert.equal(overlapping.suggestions[1]!.status, 'conflicted');
});
