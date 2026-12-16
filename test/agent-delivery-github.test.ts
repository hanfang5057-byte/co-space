import assert from 'node:assert/strict';
import test from 'node:test';
import { github } from '../scripts/agent/delivery-github.mts';
import { planDelivery } from '../scripts/agent/delivery.mts';
import { completeEvidence, withEvidence } from '../scripts/agent/evidence.mts';
import { REQUIRED_CHECKS } from '../scripts/agent/queue.mts';

const repo = 'owner/project';
const pr = 42;
const issue = 197;
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const patch = 'f'.repeat(64);

function fixture(overrides: Record<string, unknown> = {}) {
  const state = {
    author: 'cospace-issue-agent[bot]',
    files: ['.github/workflows/ci.yml'],
    labels: ['risk:normal'],
    head,
    base,
    baseTime: '2026-01-01T00:00:00Z',
    gateEvent: 'pull_request_review',
    emptyGateLinks: false,
    recordBase: base,
    recordMode: '',
    recordReview: 1,
    recordRun: 21,
    evidenceHead: head,
    evidenceBase: base,
    evidenceState: 'complete' as 'complete' | 'human',
    reviews: [
      {
        id: 1,
        state: 'APPROVED',
        commit_id: head,
        user: { id: 230938498, login: 'hanfang5057-byte' },
        body: '',
        submitted_at: '2026-01-02T00:00:00Z',
      },
    ],
    comments: [] as Record<string, unknown>[],
    envApproved: true,
    gateBase: base,
    gateHead: head,
    gateConclusion: 'success',
    approvalConclusion: 'success',
    ciConclusion: 'success',
    ...overrides,
  };
  const body = withEvidence(
    'Closes #' + issue + '\n',
    completeEvidence(
      {
        acceptance:
          state.evidenceState === 'human'
            ? [
                { criterion: 'works', status: 'passed', evidence: 'test' },
                { criterion: 'host', status: 'human', owner: 'maintainer', missing: 'real host' },
              ]
            : [{ criterion: 'works', status: 'passed', evidence: 'test' }],
        tests: [{ name: 'unit', status: 'passed', command: 'npm test' }],
        uncovered: [],
        risks: ['none'],
      },
      {
        pr,
        head: state.evidenceHead,
        base: state.evidenceBase,
        patch,
      },
    ),
  );
  const prRow = {
    number: pr,
    state: 'open',
    draft: false,
    auto_merge: null,
    user: { login: state.author },
    labels: state.labels.map((name) => ({ name })),
    head: { ref: 'codex/issue-' + issue, sha: state.head, repo: { full_name: repo } },
    base: { ref: 'dev', sha: state.base, repo: { full_name: repo } },
    body,
    changed_files: state.files.length,
    mergeable: true,
    merge_commit_sha: 'c'.repeat(40),
    mergeable_state: 'clean',
  };
  const gate = {
    id: 21,
    check_suite_id: 333,
    head_sha: state.gateHead,
    event: state.gateEvent,
    run_attempt: 1,
    status: 'completed',
    conclusion: state.gateConclusion,
    pull_requests: state.emptyGateLinks
      ? []
      : [
          {
            number: pr,
            base: { sha: state.gateBase },
            head: { sha: state.gateHead },
          },
        ],
  };
  const ciRun = {
    id: 12,
    head_sha: state.head,
    event: 'pull_request',
    run_attempt: 1,
    status: 'completed',
    conclusion: state.ciConclusion === 'cancelled' ? 'cancelled' : 'completed',
    pull_requests: [{ number: pr, base: { sha: state.base }, head: { sha: state.head } }],
  };
  const recordMode =
    state.recordMode || (state.author.startsWith('cospace-issue-agent') ? 'native' : 'env');
  const recordTitle =
    recordMode === 'native'
      ? `base=${state.recordBase};mode=native;review=${state.recordReview};run=${state.recordRun}`
      : `base=${state.recordBase};mode=env;run=${state.recordRun}`;
  const execute = (_binary: string, args: string[]) => {
    const joined = args.join(' ');
    const path = args.find((arg) => arg.startsWith('repos/' + repo + '/')) ?? '';
    if (path.includes('contents/delivery.json'))
      return JSON.stringify({
        version: 1,
        adopted: true,
        adoption: { actor: 230938498, run: 1 },
        tasks: [],
        requests: [],
      });
    if (path.includes('/pulls/' + pr + '/reviews')) return JSON.stringify([state.reviews]);
    if (path.includes('/pulls/' + pr + '/comments')) return JSON.stringify([state.comments]);
    if (path.includes('/pulls/' + pr + '/files'))
      return JSON.stringify([state.files.map((filename) => ({ filename }))]);
    if (path.includes('/pulls/' + pr)) return JSON.stringify(prRow);
    if (path.includes('/issues/' + issue))
      return JSON.stringify({
        state: 'open',
        labels: [],
        body: 'Priority: p1\nWrite-Scope: []\nExclusive-Resources: []',
      });
    if (path.includes('/commits/dev'))
      return JSON.stringify({
        sha: state.base,
        commit: { committer: { date: state.baseTime } },
      });
    if (path.includes('/actions/workflows/ci.yml/runs'))
      return JSON.stringify({ workflow_runs: [ciRun] });
    if (path.includes('/attempts/'))
      return JSON.stringify({
        total_count: REQUIRED_CHECKS.length,
        jobs: REQUIRED_CHECKS.map((name) => ({ name, conclusion: state.ciConclusion })),
      });
    if (path.includes('/check-runs'))
      return JSON.stringify({
        check_runs: [
          {
            id: 3,
            name: 'Check human approval',
            head_sha: state.head,
            app: { slug: 'github-actions' },
            conclusion: state.approvalConclusion,
            check_suite: { id: 333 },
          },
          {
            id: 4,
            name: 'cospace-approval/pr-' + pr,
            head_sha: state.head,
            app: { slug: 'github-actions' },
            conclusion: 'success',
            check_suite: { id: 444 },
            output: { title: recordTitle, summary: 'approval record' },
          },
        ],
      });
    if (path.includes('/actions/workflows/agent-approval.yml/runs')) {
      const event = /event=([^&]+)/u.exec(path)?.[1] ?? '';
      return JSON.stringify({ workflow_runs: event === state.gateEvent ? [gate] : [] });
    }
    if (path.includes('/check-suites/333'))
      return JSON.stringify({
        pull_requests: [{ number: pr, base: { sha: state.base }, head: { sha: state.head } }],
      });
    if (path.includes('/actions/runs/21/approvals'))
      return JSON.stringify([
        state.envApproved
          ? [
              {
                state: 'approved',
                environments: [{ name: 'agent-human-approval' }],
                user: { id: 230938498, login: 'hanfang5057-byte' },
              },
            ]
          : [],
      ]);
    throw new Error('Unexpected operation ' + joined);
  };
  return {
    state,
    body,
    client: github(repo, 'gh', execute),
  };
}

test('evidence submission plus CI and a native maintainer approval admits a bot PR', () => {
  const { client, state } = fixture();
  assert.equal(client.admission(pr, state.head, true), true);
  const observation = client.observe(pr);
  assert.equal(observation.evidence?.state, 'complete');
  assert.equal(observation.approved, true);
  assert.equal(planDelivery(observation, [], Date.now()).phase, 'eligible');
});

test('comments and non-approval reviews never impersonate approval', () => {
  const commented = fixture({
    reviews: [
      {
        id: 2,
        state: 'COMMENTED',
        commit_id: head,
        user: { id: 230938498, login: 'hanfang5057-byte' },
        body: 'Approve',
        submitted_at: '2026-01-02T00:00:00Z',
      },
    ],
    comments: [{ body: 'Approved by maintainer', user: { login: 'hanfang5057-byte' } }],
  });
  assert.equal(commented.client.admission(pr, head, true), false);
  const noReview = fixture({ reviews: [] });
  assert.equal(noReview.client.admission(pr, head, true), false);
});

test('approval and CI are bound to the current head and base', () => {
  const oldApproval = fixture({
    reviews: [
      {
        id: 1,
        state: 'APPROVED',
        commit_id: 'd'.repeat(40),
        user: { id: 230938498, login: 'hanfang5057-byte' },
        body: '',
        submitted_at: '2026-01-02T00:00:00Z',
      },
    ],
  });
  assert.equal(oldApproval.client.admission(pr, head, true), false);

  const movedBase = fixture({ base: 'e'.repeat(40), gateBase: base });
  assert.equal(movedBase.client.admission(pr, head, true), false);
  const observation = movedBase.client.observe(pr);
  assert.equal(observation.evidence?.state, 'stale');
  assert.equal(observation.approved, false);

  const changedHead = fixture({ head: 'e'.repeat(40), evidenceHead: head, gateHead: head });
  assert.equal(changedHead.client.admission(pr, 'e'.repeat(40), true), false);
});

test('cancelled or skipped required CI never passes', () => {
  const cancelled = fixture({ ciConclusion: 'cancelled' });
  const observation = cancelled.client.observe(pr);
  assert.equal(observation.ci, 'infrastructure');
  assert.equal(observation.approved, true);
  assert.equal(cancelled.client.admission(pr, head, true), false);
});

test('maintainer request changes preserves actionable feedback and blocks merge', () => {
  const changes = fixture({
    reviews: [
      {
        id: 9,
        state: 'CHANGES_REQUESTED',
        commit_id: head,
        user: { id: 230938498, login: 'hanfang5057-byte' },
        body: 'Please fix the missing failure case.',
        submitted_at: '2026-01-02T00:00:00Z',
      },
    ],
    comments: [
      {
        pull_request_review_id: 9,
        path: 'packages/review-core/src/kernel.ts',
        line: 12,
        body: 'Add the negative test here.',
      },
    ],
  });
  const observation = changes.client.observe(pr);
  assert.equal(observation.approved, false);
  assert.equal(observation.changesRequested?.id, 9);
  assert.match(observation.changesRequested?.comments[0] ?? '', /negative test/u);
  assert.equal(changes.client.admission(pr, head, true), false);
  const plan = planDelivery(observation, [], Date.now());
  assert.equal(plan.phase, 'rework');
  assert.match(plan.tasks.find((task) => task.kind === 'repair')?.feedback ?? '', /failure case/u);
});

test('human acceptance evidence requires a human decision but keeps personal PRs compatible', () => {
  const botHuman = fixture({ evidenceState: 'human', reviews: [] });
  assert.equal(botHuman.client.admission(pr, head, true), false);
  const observationPending = botHuman.client.observe(pr);
  assert.equal(observationPending.evidence?.state, 'human_pending');
  assert.equal(observationPending.approved, false);
  assert.equal(planDelivery(observationPending, [], Date.now()).phase, 'awaiting_decision');
  const botHumanApproved = fixture({ evidenceState: 'human' });
  const observation = botHumanApproved.client.observe(pr);
  assert.equal(observation.evidence?.state, 'human_pending');
  assert.equal(observation.approved, true);
  assert.equal(planDelivery(observation, [], Date.now()).phase, 'eligible');
  assert.equal(botHumanApproved.client.admission(pr, head, true), true);

  const personal = fixture({
    author: 'hanfang5057-byte',
    files: ['packages/review-core/src/kernel.ts'],
    labels: ['risk:high'],
    reviews: [],
    gateEvent: 'pull_request',
    envApproved: true,
  });
  assert.equal(personal.client.admission(pr, head, true), true);
  const personalRejected = fixture({
    author: 'hanfang5057-byte',
    files: ['packages/review-core/src/kernel.ts'],
    labels: ['risk:high'],
    reviews: [],
    gateEvent: 'pull_request',
    envApproved: false,
  });
  assert.equal(personalRejected.client.admission(pr, head, true), false);
});

test('a review-triggered native approval advances without editing the PR', () => {
  const { client, state } = fixture({ gateEvent: 'pull_request_review' });
  assert.equal(client.admission(pr, state.head, true), true);
  const observation = client.observe(pr);
  assert.equal(observation.approved, true);
  assert.equal(planDelivery(observation, [], Date.now()).phase, 'eligible');
});

test('an old native approval does not bind to an advanced base with the same head', () => {
  const nextBase = 'e'.repeat(40);
  const advanced = fixture({
    base: nextBase,
    evidenceBase: nextBase,
    // The new base commit is older than the review timestamp; base identity
    // must come from the persisted approval record, not timestamps.
    baseTime: '2025-12-31T00:00:00Z',
    gateBase: nextBase,
    gateHead: head,
    recordBase: base,
  });
  const observation = advanced.client.observe(pr);
  assert.equal(observation.evidence?.state, 'complete');
  assert.equal(observation.approved, false);
  assert.equal(advanced.client.admission(pr, head, true), false);
  assert.equal(planDelivery(observation, [], Date.now()).reason, 'approval_required');

  const reapproved = fixture({
    base: nextBase,
    evidenceBase: nextBase,
    baseTime: '2025-12-31T00:00:00Z',
    gateBase: nextBase,
    gateHead: head,
    recordBase: nextBase,
    recordReview: 2,
    reviews: [
      {
        id: 2,
        state: 'APPROVED',
        commit_id: head,
        user: { id: 230938498, login: 'hanfang5057-byte' },
        body: '',
        submitted_at: '2026-01-04T00:00:00Z',
      },
    ],
  });
  assert.equal(reapproved.client.admission(pr, head, true), true);
});

test('a review-triggered run without direct PR links resolves its suite links', () => {
  const { client, state } = fixture({
    gateEvent: 'pull_request_review',
    emptyGateLinks: true,
  });
  assert.equal(client.admission(pr, state.head, true), true);
});

test('a metadata-triggered gate run cannot replace the native review decision', () => {
  const metadata = fixture({ gateEvent: 'pull_request' });
  assert.equal(metadata.client.admission(pr, head, true), false);
  const observation = metadata.client.observe(pr);
  assert.equal(observation.approved, false);
});
