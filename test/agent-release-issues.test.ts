import assert from 'node:assert/strict';
import test from 'node:test';
import { parseClosingIssueNumbers, readPullRequestBody } from '../scripts/agent/release-issues.mts';

test('closing references are read from prose, not code fences', () => {
  const body = [
    'Implements the change.',
    '',
    'Closes #12',
    'fixes #13',
    'Resolves #12',
    '```text',
    'Closes #99',
    '```',
    'Closes #14',
  ].join('\n');
  assert.deepEqual(parseClosingIssueNumbers(body), [12, 13, 14]);
});

test('closing references ignore malformed values', () => {
  assert.deepEqual(parseClosingIssueNumbers('Closes #0\nCloses #abc\nFixes #42'), [42]);
  assert.deepEqual(parseClosingIssueNumbers('No issue here.'), []);
});

test('the PR body is validated before queueing issues', () => {
  assert.equal(readPullRequestBody({ body: 'Closes #1' }), 'Closes #1');
  assert.equal(readPullRequestBody({ body: 3 }), null);
  assert.equal(readPullRequestBody(null), null);
});
