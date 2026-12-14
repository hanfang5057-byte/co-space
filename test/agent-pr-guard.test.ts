import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  evaluatePullRequest,
  isProtectedPath,
  PROTECTED_FILES,
  PROTECTED_PREFIXES,
  readGuardInput,
  type PullRequestGuardInput,
} from '../scripts/agent/pr-guard.mts';

const base = (overrides: Partial<PullRequestGuardInput> = {}): PullRequestGuardInput => ({
  base: 'dev',
  body: 'Fixes a bug.\n\nCloses #42',
  files: ['packages/review-core/src/kernel.ts'],
  labels: ['agent:pr-open'],
  author: 'cospace-issue-agent[bot]',
  title: 'Fix the bug',
  additions: 20,
  deletions: 5,
  head: 'a'.repeat(40),
  reviews: [],
  ...overrides,
});

const approval = { author: 'hanfang5057-byte', commit: 'a'.repeat(40), state: 'APPROVED' };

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

test('GitHub App authors are guarded even when their PR has no flow labels', () => {
  for (const author of ['cospace-issue-agent[bot]', 'cospace-reviewer-agent[bot]']) {
    const pr = base({ author, labels: [] });
    assert.equal(evaluatePullRequest(pr).ok, true);
    assert.match(evaluatePullRequest({ ...pr, body: '' }).errors.join('\n'), /closing reference/);
    assert.match(evaluatePullRequest({ ...pr, base: 'main' }).errors.join('\n'), /must target dev/);
    assert.match(
      evaluatePullRequest({ ...pr, files: ['.github/workflows/ci.yml'] }).errors.join('\n'),
      /human-approved/,
    );
  }
});

test('an Agent needs human approval to change its verification rules', () => {
  for (const file of [
    'AGENTS.md',
    'eslint.config.mjs',
    'tsconfig.json',
    'package.json',
    'scripts/verify-adapter-boundaries.mts',
    'scripts/lib/architecture-dependencies.mts',
    'scripts/lib/kernel-purity.mts',
    'test/agent-pr-guard.test.ts',
    'test/architecture-dependencies.test.ts',
  ]) {
    assert.equal(isProtectedPath(file), true, file);
    assert.equal(evaluatePullRequest(base({ files: [file] })).ok, false, file);
  }
  assert.equal(isProtectedPath('test/agent-pr-guard.test.ts.bak'), false);
});

test('the required check loads the guard from the base SHA with a read-only token', () => {
  const workflow = readFileSync(
    new URL('../.github/workflows/agent-pr-guard.yml', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(workflow, /^ {2}pull_request_target:/m);
  assert.match(workflow, /^ {2}pull_request:\n {4}types:.*\n {4}branches: \[dev\]$/m);
  assert.match(workflow, /^ {2}pull_request_review:\n {4}types: \[submitted, dismissed\]$/m);
  assert.match(workflow, /^ {4}name: Check agent PR contract$/m);
  assert.match(workflow, /^ {4}if: github\.event\.pull_request\.base\.ref == 'dev'$/m);
  assert.match(workflow, /group: agent-pr-guard-\$\{\{ github\.event\.pull_request\.number \}\}/u);
  assert.match(workflow, /cancel-in-progress: false/u);
  assert.match(workflow, /^ +ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}$/m);
  assert.match(workflow, /^ +persist-credentials: false$/m);
  assert.doesNotMatch(workflow, /^ +\w+: write$/m);
  assert.doesNotMatch(workflow, /^ +ref:.*pull_request\.head/m);
});

test('CODEOWNERS protects the same guard and release paths', () => {
  const owners = readFileSync(new URL('../.github/CODEOWNERS', import.meta.url), 'utf8');
  const paths = owners
    .split('\n')
    .map((line) => /^(\S+)\s+@hanfang5057-byte\s*$/u.exec(line)?.[1])
    .filter((file): file is string => Boolean(file))
    .map((file) => file.replace(/^\//u, '').replace(/-\*$/u, '-'));
  assert.deepEqual(
    [...paths].sort(),
    [...PROTECTED_FILES, ...PROTECTED_PREFIXES, 'scripts/*release*'].sort(),
  );
});

test('protected paths and high-risk changes need a human approval label', () => {
  for (const file of ['.github/workflows/ci.yml', 'release/npm-version.json', 'install/install.sh'])
    assert.equal(isProtectedPath(file), true);
  assert.equal(isProtectedPath('packages/review-ui/src/SpaceApp.tsx'), false);

  const protectedPr = base({ files: ['release/npm-version.json'] });
  assert.equal(evaluatePullRequest(protectedPr).ok, false);
  assert.equal(
    evaluatePullRequest({
      ...protectedPr,
      labels: [...protectedPr.labels, 'human-approved'],
      reviews: [approval],
    }).ok,
    true,
  );

  assert.equal(evaluatePullRequest(base({ labels: ['agent:review', 'risk:high'] })).ok, false);
  assert.equal(
    evaluatePullRequest(
      base({ labels: ['agent:review', 'risk:high', 'human-approved'], reviews: [approval] }),
    ).ok,
    true,
  );
});

test('a protected Agent PR needs a maintainer review on the commit being checked', () => {
  const pr = base({ labels: ['human-approved'], files: ['eslint.config.mjs'] });
  for (const reviews of [
    [],
    [{ ...approval, author: 'cospace-reviewer-agent[bot]' }],
    [{ ...approval, commit: 'b'.repeat(40) }],
    [{ ...approval, state: 'DISMISSED' }],
    [approval, { ...approval, state: 'CHANGES_REQUESTED' }],
  ]) {
    assert.match(evaluatePullRequest({ ...pr, reviews }).errors.join('\n'), /maintainer approval/);
  }
  assert.equal(
    evaluatePullRequest({ ...pr, reviews: [approval, { ...approval, state: 'COMMENTED' }] }).ok,
    true,
  );
});

test('human PRs get warnings instead of being blocked by the agent contract', () => {
  const result = evaluatePullRequest(
    base({ author: 'maintainer', body: 'Human change.', files: ['.github/workflows/ci.yml'] }),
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

test('renamed files retain the protection of the old path', () => {
  const pr = readGuardInput({
    baseRefName: 'dev',
    body: 'Closes #1',
    title: 'Rename',
    author: { login: 'cospace-issue-agent[bot]' },
    labels: [],
    files: [{ path: 'regular.mjs', previousPath: 'eslint.config.mjs' }],
  });
  assert.ok(pr);
  assert.equal(evaluatePullRequest(pr).ok, false);
});

test('CLI and REST App authors share the same restrictions', () => {
  for (const author of [
    'app/cospace-issue-agent',
    'app/cospace-reviewer-agent',
    'cospace-issue-agent[bot]',
  ]) {
    assert.equal(evaluatePullRequest(base({ author, body: '' })).ok, false);
  }
});
test('installation, trust, authentication and agent policy require approval', () => {
  for (const file of [
    'apps/cospace-companion/src/install.rs',
    'apps/cospace-companion/src/update/trust.rs',
    'scripts/sign-companion-update.mts',
    'scripts/companion-contract.mts',
    'docs/agent-prompts.md',
    'docs/agent-automation.md',
    'adapters/dsh/server/user.ts',
  ])
    assert.ok(isProtectedPath(file), file);
});
test('revision and conflict states block even with stale approval', () => {
  for (const state of ['agent:conflict', 'agent:changes-requested'])
    assert.equal(evaluatePullRequest(base({ labels: [state, 'agent:approved'] })).ok, false);
});

test('personal batch PR requires review for the exact head and matching issue', () => {
  const pr = {
    ...base({ author: 'hanfang5057-byte', labels: ['agent:merge-ready'] }),
    branch: 'codex/issue-42',
  };
  assert.equal(evaluatePullRequest(pr).ok, false);
  const reviewed = { ...pr, body: pr.body + '\n<!-- cospace-reviewed ' + pr.head + ' -->' };
  assert.equal(evaluatePullRequest(reviewed).ok, true);
  assert.equal(evaluatePullRequest({ ...reviewed, head: 'b'.repeat(40) }).ok, false);
  assert.equal(evaluatePullRequest({ ...reviewed, labels: ['agent:review'] }).ok, false);
  assert.equal(evaluatePullRequest({ ...reviewed, branch: 'codex/issue-43' }).ok, false);
  assert.equal(evaluatePullRequest({ ...reviewed, files: ['AGENTS.md'] }).ok, false);
});
