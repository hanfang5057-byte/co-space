import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluatePullRequest,
  isProtectedPath,
  readGuardInput,
  type PullRequestGuardInput,
} from '../scripts/agent/pr-guard.mts';

const base = (overrides: Partial<PullRequestGuardInput> = {}): PullRequestGuardInput => ({
  base: 'dev',
  body: 'Fixes a bug.\n\nCloses #42',
  files: ['packages/review-core/src/kernel.ts'],
  labels: ['agent:pr-open'],
  author: 'agent-a',
  title: 'Fix the bug',
  additions: 20,
  deletions: 5,
  ...overrides,
});

test('an agent PR with an issue link and normal files may proceed', () => {
  const result = evaluatePullRequest(base());
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
});

test('agent PRs must target dev and reference their issue', () => {
  assert.equal(evaluatePullRequest(base({ base: 'main' })).ok, false);
  const missing = evaluatePullRequest(base({ body: 'Just a summary.' }));
  assert.equal(missing.ok, false);
  assert.match(missing.errors.join('\n'), /closing reference/);
});

test('protected paths and high-risk changes need a human approval label', () => {
  for (const file of ['.github/workflows/ci.yml', 'release/npm-version.json', 'install/install.sh'])
    assert.equal(isProtectedPath(file), true);
  assert.equal(isProtectedPath('packages/review-ui/src/SpaceApp.tsx'), false);

  const protectedPr = base({ files: ['release/npm-version.json'] });
  assert.equal(evaluatePullRequest(protectedPr).ok, false);
  assert.equal(
    evaluatePullRequest({ ...protectedPr, labels: [...protectedPr.labels, 'human-approved'] }).ok,
    true,
  );

  assert.equal(evaluatePullRequest(base({ labels: ['agent:review', 'risk:high'] })).ok, false);
  assert.equal(
    evaluatePullRequest(base({ labels: ['agent:review', 'risk:high', 'human-approved'] })).ok,
    true,
  );
});

test('human PRs get warnings instead of being blocked by the agent contract', () => {
  const result = evaluatePullRequest(
    base({ labels: [], body: 'Human change.', files: ['.github/workflows/ci.yml'] }),
  );
  assert.equal(result.ok, true);
  assert.match(result.warnings.join('\n'), /Protected paths/);
});

test('needs-human and do-not-merge always block', () => {
  assert.equal(evaluatePullRequest(base({ labels: ['agent:pr-open', 'needs-human'] })).ok, false);
  assert.equal(evaluatePullRequest(base({ labels: ['agent:pr-open', 'do-not-merge'] })).ok, false);
});

test('gh pr view payloads are validated before use', () => {
  const parsed = readGuardInput({
    baseRefName: 'dev',
    body: 'Closes #1',
    files: [{ path: 'a.ts' }],
    labels: [{ name: 'agent:pr-open' }],
    author: { login: 'agent-a' },
    title: 'Fix',
    additions: 1,
    deletions: 0,
  });
  assert.ok(parsed);
  assert.deepEqual(parsed.files, ['a.ts']);
  assert.deepEqual(parsed.labels, ['agent:pr-open']);
  assert.equal(readGuardInput({ baseRefName: 'dev' }), null);
});
