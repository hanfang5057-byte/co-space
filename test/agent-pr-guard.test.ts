import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import test from 'node:test';
import {
  evaluatePullRequest,
  isAgentPullRequest,
  isProtectedPath,
  PROTECTED_FILES,
  PROTECTED_PREFIXES,
  readGuardInput,
  requiresHumanApproval,
  type PullRequestGuardInput,
} from '../scripts/agent/pr-guard.mts';
import { approvalRequired } from '../scripts/agent/approval.mts';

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
  ...overrides,
});

test('an agent PR with an issue link and normal files may proceed', () => {
  const result = evaluatePullRequest(base());
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.equal(requiresHumanApproval(base()), false);
  assert.equal(isAgentPullRequest(base()), true);
  assert.equal(
    isAgentPullRequest(base({ author: 'maintainer', branch: 'feature/change', labels: [] })),
    false,
  );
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
    const guarded = { ...pr, files: ['.github/workflows/ci.yml'] };
    assert.equal(evaluatePullRequest(guarded).ok, true);
    assert.match(evaluatePullRequest(guarded).warnings.join('\n'), /human approval/);
    assert.equal(requiresHumanApproval(guarded), true);
  }
});

test('an Agent needs a separate human approval to change its verification rules', () => {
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
    const pr = base({ files: [file] });
    assert.equal(evaluatePullRequest(pr).ok, true, file);
    assert.equal(requiresHumanApproval(pr), true, file);
  }
  assert.equal(isProtectedPath('test/agent-pr-guard.test.ts.bak'), false);
});

test('the contract workflow loads the base SHA with a read-only token', () => {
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
  assert.doesNotMatch(workflow, /reviews\?per_page/u);
});

test('the approval gate waits on a protected environment and fails closed', () => {
  const workflow = readFileSync(
    new URL('../.github/workflows/agent-approval.yml', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(workflow, /^ {2}pull_request_target:/m);
  assert.match(
    workflow,
    /^ {2}pull_request_review:\n {4}types: \[submitted, edited, dismissed\]$/m,
  );
  assert.match(
    workflow,
    /^ {2}pull_request:\n {4}types: \[opened, synchronize, reopened, edited, labeled, unlabeled\]\n {4}branches: \[dev\]$/m,
  );

  assert.match(workflow, /^ {2}contents: read\n {2}pull-requests: read$/m);
  assert.deepEqual(
    [...new Set([...workflow.matchAll(/^ +\w+: (write)$/gm)].map((match) => match[0].trim()))],
    ['checks: write'],
  );
  assert.doesNotMatch(workflow, /secrets\./u);
  assert.match(workflow, /group: agent-approval-\$\{\{ github\.event\.pull_request\.number \}\}/u);
  assert.match(workflow, /cancel-in-progress: true/u);
  const gate = workflow.split('\n  gate:')[1] ?? '';
  assert.match(gate, /^ {4}name: Check human approval$/m);
  assert.ok(gate.includes('if: ${{ !cancelled() }}'));
  assert.doesNotMatch(workflow, /Ignore unrelated metadata|github\.event\.changes/u);
  assert.match(gate, /^ {4}needs: classify$/m);
  assert.ok(
    gate.includes(
      "needs.classify.outputs.required == 'true' && needs.classify.outputs.native != 'true' && 'agent-human-approval' || 'agent-ordinary'",
    ),
  );
  assert.match(gate, /runs\/\$GITHUB_RUN_ID\/approvals/u);
  assert.doesNotMatch(workflow, /^ {2}approval:/m);
  assert.doesNotMatch(workflow, /always\(\)/u);
  assert.match(workflow, /^ +ref: \$\{\{ github\.event\.pull_request\.base\.sha \}\}$/m);
  assert.match(workflow, /^ +persist-credentials: false$/m);
  assert.doesNotMatch(workflow, /^ +ref:.*pull_request\.head/m);
  assert.match(workflow, /issues\/\$issue/u);
  assert.match(workflow, /CLASSIFY" != "success"/u);
  assert.ok(gate.includes('if [ "$REQUIRED" = "false" ]; then exit 0; fi'));
  assert.match(workflow, /REQUIRED" != "true" \] && \[ "\$REQUIRED" != "false"/u);
  assert.match(workflow, /true\|false\) ;;/u);
  assert.match(workflow, /native == 'true'|NATIVE" = "true"/u);
  assert.match(workflow, /cospace-approval\/pr-/u);
  assert.match(workflow, /check-runs/u);
  assert.match(workflow, /base=\$BASE_SHA/u);
  assert.match(workflow, /! -f scripts\/agent\/approval\.mts/u);
  assert.doesNotMatch(workflow, /npm publish|gh release|tcb hosting/u);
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

test('protected paths and high-risk changes need the separate approval gate', () => {
  for (const file of ['.github/workflows/ci.yml', 'release/npm-version.json', 'install/install.sh'])
    assert.equal(isProtectedPath(file), true);
  assert.equal(isProtectedPath('packages/review-ui/src/SpaceApp.tsx'), false);

  const protectedPr = base({ files: ['release/npm-version.json'] });
  assert.equal(evaluatePullRequest(protectedPr).ok, true);
  assert.match(evaluatePullRequest(protectedPr).warnings.join('\n'), /human approval/);
  assert.equal(requiresHumanApproval(protectedPr), true);

  const highRisk = base({ labels: ['agent:pr-open', 'risk:high'] });
  assert.equal(evaluatePullRequest(highRisk).ok, true);
  assert.equal(requiresHumanApproval(highRisk), true);
  assert.equal(
    requiresHumanApproval(base({ labels: ['agent:pr-open'], issueLabels: ['risk:high'] })),
    true,
  );
  assert.equal(requiresHumanApproval(base({ labels: ['agent:pr-open'] })), false);
});

test('human PRs keep the same protected-path and risk approval requirement', () => {
  const protectedResult = evaluatePullRequest(
    base({
      author: 'maintainer',
      body: 'Human change.',
      files: ['.github/workflows/ci.yml'],
      labels: [],
    }),
  );
  assert.equal(protectedResult.ok, true);
  assert.match(protectedResult.warnings.join('\n'), /Protected paths/);
  assert.match(protectedResult.warnings.join('\n'), /human approval/);
  assert.equal(requiresHumanApproval(base({ author: 'maintainer', files: ['AGENTS.md'] })), true);
  assert.equal(
    requiresHumanApproval(base({ author: 'maintainer', files: ['packages/review-ui/src/a.tsx'] })),
    false,
  );
  assert.equal(
    requiresHumanApproval(
      base({
        author: 'maintainer',
        labels: ['risk:high'],
        files: ['packages/review-ui/src/a.tsx'],
      }),
    ),
    true,
  );
});

test('needs-human and do-not-merge always block', () => {
  assert.equal(evaluatePullRequest(base({ labels: ['agent:pr-open', 'needs-human'] })).ok, false);
  assert.equal(evaluatePullRequest(base({ labels: ['agent:pr-open', 'do-not-merge'] })).ok, false);
  assert.equal(
    evaluatePullRequest(
      base({ author: 'maintainer', labels: ['needs-human'], files: ['AGENTS.md'] }),
    ).ok,
    false,
  );
});

test('gh pr view payloads are validated before use', () => {
  const parsed = readGuardInput({
    baseRefName: 'dev',
    body: 'Closes #1',
    files: [{ path: 'a.ts' }],
    labels: [{ name: 'agent:pr-open' }],
    issueLabels: ['risk:high'],
    author: { login: 'agent-a' },
    title: 'Fix',
    additions: 1,
    deletions: 0,
  });
  assert.ok(parsed);
  assert.deepEqual(parsed.files, ['a.ts']);
  assert.deepEqual(parsed.labels, ['agent:pr-open']);
  assert.deepEqual(parsed.issueLabels, ['risk:high']);
  assert.equal(readGuardInput({ baseRefName: 'dev' }), null);
  assert.equal(
    readGuardInput({
      baseRefName: 'dev',
      body: 'Closes #1',
      files: [{ path: 'a.ts' }],
      labels: [{ name: 'agent:pr-open' }],
      issueLabels: [3],
      author: { login: 'agent-a' },
      title: 'Fix',
    }),
    null,
  );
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
  assert.equal(evaluatePullRequest(pr).ok, true);
  assert.equal(requiresHumanApproval(pr), true);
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

test('revision and conflict states block even with stale flow labels', () => {
  for (const state of ['agent:conflict', 'agent:changes-requested'])
    assert.equal(evaluatePullRequest(base({ labels: [state, 'agent:approved'] })).ok, false);
});

test('personal batch PR requires review for the exact head and matching issue', () => {
  const pr = {
    ...base({ author: 'hanfang5057-byte', labels: ['agent:pr-open'] }),
    branch: 'codex/issue-42',
  };
  assert.equal(evaluatePullRequest(pr).ok, false);
  const reviewed = { ...pr, body: pr.body + '\n<!-- cospace-reviewed ' + pr.head + ' -->' };
  assert.equal(evaluatePullRequest(reviewed, true).ok, true);
  assert.equal(evaluatePullRequest({ ...reviewed, head: 'b'.repeat(40) }).ok, false);
  assert.equal(evaluatePullRequest({ ...reviewed, labels: ['agent:review'] }).ok, false);
  assert.equal(evaluatePullRequest({ ...reviewed, branch: 'codex/issue-43' }).ok, false);
  assert.equal(evaluatePullRequest({ ...reviewed, files: ['AGENTS.md'] }, true).ok, true);
  assert.equal(requiresHumanApproval({ ...reviewed, files: ['AGENTS.md'] }), true);
});

test('a non-batch PR with a review marker is still held to the batch receipt', () => {
  const pr = base({
    author: 'hanfang5057-byte',
    branch: 'feature/change',
    body: 'Closes #42\n<!-- cospace-reviewed ' + 'a'.repeat(40) + ' -->',
    labels: ['agent:pr-open'],
  });
  assert.equal(evaluatePullRequest(pr).ok, false);
});

test('batch approval considers risk without any delivery label', () => {
  assert.equal(approvalRequired(base({ labels: ['agent:batch', 'risk:high'] })), true);
  assert.equal(approvalRequired(base({ labels: ['agent:batch'], files: ['AGENTS.md'] })), true);
});
test('only the approval gate checks actual approval evidence', () => {
  const workflow = (name: string) =>
    readFileSync(new URL('../.github/workflows/' + name + '.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(workflow('agent-pr-guard'), /reviews\?per_page/u);
  assert.match(workflow('agent-approval'), /runs\/\$GITHUB_RUN_ID\/approvals/u);
  assert.match(workflow('agent-approval'), /edited, labeled, unlabeled/u);
  assert.match(workflow('agent-issue-risk'), /issues:\s+types: \[labeled, unlabeled\]/u);
});

test('contract CLI accepts pending approval but still blocks forbidden labels', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'contract-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'pr.json');
  const run = (labels: string[]) => {
    writeFileSync(
      file,
      JSON.stringify({
        baseRefName: 'dev',
        body: 'Closes #42',
        files: [{ path: 'AGENTS.md' }],
        author: { login: 'cospace-issue-agent[bot]' },
        title: 'Check approval',
        additions: 1,
        deletions: 0,
        headRefOid: 'a'.repeat(40),
        labels: labels.map((name) => ({ name })),
      }),
    );
    return spawnSync(process.execPath, ['scripts/agent/pr-guard.mts', file], { encoding: 'utf8' });
  };
  const pending = run(['risk:high']);
  assert.equal(pending.status, 0, pending.stderr);
  for (const label of ['needs-human', 'do-not-merge']) {
    const blocked = run([label, 'human-approved']);
    assert.equal(blocked.status, 1);
    assert.ok(blocked.stderr.includes(label));
  }
});

test('contract CLI loads batch admission without a module import cycle', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'contract-cycle-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'pr.json');
  writeFileSync(
    file,
    JSON.stringify({
      baseRefName: 'dev',
      body: 'Closes #42',
      files: [{ path: 'AGENTS.md' }],
      author: { login: 'cospace-issue-agent[bot]' },
      title: 'Check batch admission loading',
      additions: 1,
      deletions: 0,
      headRefOid: 'a'.repeat(40),
      headRefName: 'codex/issue-42',
      labels: [{ name: 'agent:batch' }],
    }),
  );
  const result = spawnSync(process.execPath, ['scripts/agent/pr-guard.mts', file], {
    encoding: 'utf8',
    env: { ...process.env, REPO: '', PR: '' },
  });
  assert.notEqual(result.status, 13, result.stderr);
  assert.doesNotMatch(result.stderr, /unsettled top-level await/u);
  assert.match(result.stderr, /Invalid repository/u);
});

test('approval classification covers native reviewer mode and human acceptance todos', async () => {
  const { completeEvidence, withEvidence } = await import('../scripts/agent/evidence.mts');
  const { approvalRequired, nativeReview } = await import('../scripts/agent/approval.mts');
  const head = 'a'.repeat(40);
  const baseSha = 'b'.repeat(40);
  const evidence = completeEvidence(
    {
      acceptance: [
        { criterion: 'works', status: 'passed', evidence: 'test' },
        { criterion: 'host', status: 'human', owner: 'maintainer', missing: 'real host' },
      ],
      tests: [{ name: 'unit', status: 'passed', command: 'npm test' }],
      uncovered: [],
      risks: ['none'],
    },
    { pr: 42, head, base: baseSha, patch: 'f'.repeat(64) },
  );
  const input = base({ head, body: withEvidence('Closes #42\n', evidence) });
  assert.equal(approvalRequired({ ...input, baseSha, number: 42 }), true);
  assert.equal(nativeReview(input), true);
  assert.equal(nativeReview({ ...input, author: 'hanfang5057-byte' }), false);
  assert.equal(approvalRequired({ ...base({ head }), baseSha, number: 42 }), false);
});
