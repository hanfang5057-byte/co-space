import assert from 'node:assert/strict';
import test from 'node:test';
import {
  latestChecks,
  mergeReadiness,
  nextRole,
  plan,
  REQUIRED_CHECKS,
  queueAction,
  queueOrder,
  selectQueueHead,
} from '../scripts/agent/queue.mts';
const issue = { number: 42, labels: ['agent:in-progress'], updated: 0, assigned: false };
const pr = {
  number: 45,
  author: 'app/cospace-issue-agent',
  labels: ['agent:pr-open', 'agent:review'],
  draft: false,
  body: 'Closes #42',
  branch: 'agent/issue-42-demo',
};
test('recovery respects active leases, local work, remote work and existing PRs', () => {
  const recover = (age: number, work = false, prs: (typeof pr)[] = []) =>
    queueAction(issue, prs, age, work);
  assert.equal(recover(1000), 'wait');
  assert.equal(recover(7200001), 'retry');
  assert.equal(recover(7200001, true), 'blocked');
  assert.equal(recover(7200001, true, [pr]), 'restore');
  assert.equal(queueAction({ ...issue, assigned: true }, [], 7200001, false), 'wait');
});

test('only one role can select a PR even with stale flow labels', () => {
  assert.equal(nextRole(pr), 'reviewer');
  for (const state of ['agent:conflict', 'agent:changes-requested']) {
    const revised = { ...pr, labels: [...pr.labels, 'agent:approved', state] };
    assert.equal(nextRole(revised), 'issue');
    assert.equal(nextRole({ ...revised, labels: [...revised.labels, 'needs-human'] }), undefined);
  }
  assert.equal(nextRole({ ...pr, labels: ['agent:pr-open'] }), undefined);
  assert.equal(nextRole({ ...pr, author: 'cospace-reviewer-agent[bot]' }), undefined);
  assert.equal(nextRole({ ...pr, draft: true }), undefined);
  assert.equal(nextRole({ ...pr, author: 'cospace-issue-agent' }), undefined);
  assert.equal(queueAction(issue, [pr, pr], 7200001, false), 'blocked');
});

test('reviewed delivery states wait for the queue instead of another review', () => {
  const ready = { number: 42, body: '', labels: ['agent:pr-open'], updated: 0, assigned: false };
  const reviewed = {
    number: 7,
    branch: 'codex/issue-42',
    body: 'Closes #42',
    labels: ['agent:batch', 'agent:queued'],
    head: 'a'.repeat(40),
    author: 'owner',
    draft: false,
    stale: false,
  };
  for (const state of [
    'agent:queued',
    'agent:syncing',
    'agent:awaiting-approval',
    'agent:merge-ready',
  ])
    assert.deepEqual(
      plan([ready], [{ ...reviewed, labels: ['agent:batch', state] }], new Set(), 0, 1),
      [],
    );
  const revised = {
    ...reviewed,
    labels: ['agent:batch', 'agent:queued', 'agent:changes-requested'],
  };
  assert.equal(plan([ready], [revised], new Set(), 0, 1)[0]?.action, 'repair');
});

test('queue order is priority then the stable pull number and skips ineligible rows', () => {
  const rows = [
    { number: 30, priority: 2, eligible: true },
    { number: 8, priority: 1, eligible: false },
    { number: 20, priority: 1, eligible: true },
    { number: 9, priority: 1, eligible: true },
  ];
  assert.deepEqual(
    [...rows].sort(queueOrder).map((row) => row.number),
    [8, 9, 20, 30],
  );
  assert.equal(selectQueueHead(rows)?.number, 9);
  assert.equal(selectQueueHead(rows.map((row) => ({ ...row, eligible: false }))), undefined);
});

test('merge readiness requires a real, current and fully green pull request', () => {
  const head = 'a'.repeat(40);
  const at = '2026-01-01T00:00:00Z';
  const ready = {
    number: 45,
    state: 'OPEN',
    merged: false,
    draft: false,
    base: 'dev',
    sameRepo: true,
    head,
    body: 'Closes #42\n\n<!-- cospace-reviewed ' + head + ' -->',
    labels: ['agent:batch', 'agent:merge-ready'],
    issueLabels: ['agent:pr-open'],
    mergeable: 'MERGEABLE',
    mergeState: 'CLEAN',
    reviewDecision: '',
    checks: [
      ...REQUIRED_CHECKS.map((name) => ({ name, conclusion: 'SUCCESS', at })),
      { name: 'Check agent PR contract', conclusion: 'SUCCESS', at },
      { name: 'Check human approval', conclusion: 'SUCCESS', at },
    ],
    unresolvedDiscussions: 0,
  };
  assert.deepEqual(mergeReadiness(ready), { ready: true, blockers: [] });
  const codes = (patch: Partial<typeof ready>) =>
    mergeReadiness({ ...ready, ...patch }).blockers.map((blocker) => blocker.code);

  assert.deepEqual(codes({ draft: true }), ['draft']);
  assert.deepEqual(codes({ mergeState: 'BEHIND' }), ['behind']);
  assert.deepEqual(codes({ mergeState: 'DIRTY', mergeable: 'CONFLICTING' }), ['conflict']);
  assert.deepEqual(codes({ mergeState: 'UNKNOWN' }), ['unknown']);
  assert.deepEqual(codes({ mergeable: 'UNKNOWN' }), ['unknown']);
  assert.deepEqual(codes({ mergeState: 'BLOCKED' }), ['blocked']);
  assert.deepEqual(codes({ base: 'main' }), ['base']);
  assert.deepEqual(codes({ sameRepo: false }), ['cross-repo']);
  assert.deepEqual(codes({ state: 'CLOSED' }), ['closed']);
  assert.deepEqual(codes({ state: 'CLOSED', merged: true }), ['merged']);
  assert.deepEqual(codes({ body: 'Closes #42' }), ['review']);
  assert.deepEqual(codes({ reviewDecision: 'CHANGES_REQUESTED' }), ['changes']);
  assert.deepEqual(codes({ reviewDecision: 'REVIEW_REQUIRED' }), ['review-required']);
  assert.deepEqual(codes({ unresolvedDiscussions: 2 }), ['discussion']);
  assert.deepEqual(codes({ labels: ['agent:batch', 'agent:merge-ready', 'needs-human'] }), [
    'label',
  ]);
  assert.deepEqual(codes({ labels: ['agent:batch', 'agent:queued'] }), ['queue']);
  assert.deepEqual(codes({ issueLabels: ['release:pending'] }), ['label']);
  assert.deepEqual(
    codes({
      checks: ready.checks.map((check) =>
        check.name === 'Check human approval' ? { ...check, conclusion: 'PENDING' } : check,
      ),
    }),
    ['approval'],
  );
  assert.deepEqual(
    codes({
      checks: ready.checks.map((check) =>
        check.name === REQUIRED_CHECKS[0] ? { ...check, conclusion: 'PENDING' } : check,
      ),
    }),
    ['checks'],
  );
  assert.deepEqual(
    codes({
      checks: ready.checks.map((check) =>
        check.name === 'Check agent PR contract' ? { ...check, conclusion: 'FAILURE' } : check,
      ),
    }),
    ['contract'],
  );
});

test('latest checks ignore superseded failures and keep the newest result', () => {
  const old = '2026-01-01T00:00:00Z';
  const fresh = '2026-01-02T00:00:00Z';
  const raw = [
    { name: 'unit', conclusion: 'FAILURE', at: fresh },
    { name: 'unit', conclusion: 'SUCCESS', at: old },
    { name: 'lint', conclusion: 'SUCCESS', at: old },
    { name: 'lint', conclusion: 'CANCELLED', at: fresh },
  ];
  assert.deepEqual(
    latestChecks(raw).map(({ name, conclusion }) => ({ name, conclusion })),
    [
      { name: 'unit', conclusion: 'FAILURE' },
      { name: 'lint', conclusion: 'CANCELLED' },
    ],
  );
});
