import assert from 'node:assert/strict';
import test from 'node:test';
import { nextRole, queueAction } from '../scripts/agent/queue.mts';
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
