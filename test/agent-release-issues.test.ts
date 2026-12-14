import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  queuedPRs,
  parseClosingIssueNumbers,
  readPullRequestBody,
} from '../scripts/agent/release-issues.mts';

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

test('release closure uses both immutable promotion outputs and waits for publication', () => {
  const workflow = readFileSync('.github/workflows/release.yml', 'utf8');
  assert.match(workflow, /needs\.promote\.outputs\.dev_sha/);
  assert.match(workflow, /release-issues\.mts close --dev "\$DEV_SHA" --sha "\$MAIN_SHA"/);
});

test('release queue accepts only Actions receipts and retains every distinct merge', () => {
  const receipt = (id: number, login = 'github-actions[bot]') => ({
    user: { login },
    body:
      'Included in the next release after #' +
      id +
      ' merged to dev. This issue closes after the promotion reaches main.',
  });
  assert.deepEqual(
    queuedPRs([receipt(125), receipt(125), receipt(129), receipt(130, 'human')]),
    [125, 129],
  );
});
