import assert from 'node:assert/strict';
import test from 'node:test';
import { planDelivery, transact, type Observation } from '../scripts/agent/delivery.mts';
const current: Observation = {
  pr: 252,
  head: 'a'.repeat(40),
  base: 'b'.repeat(40),
  candidate: 'c'.repeat(40),
  risk: 'normal',
  hold: false,
  dependencies: [],
  ci: 'passed',
  run: 12,
  reviewed: true,
  approved: true,
  behind: false,
  conflict: false,
};
test('waiting for approval does not reserve the branch or block independent work', () => {
  assert.equal(
    planDelivery({ ...current, pr: 251, approved: false }, [], 1).phase,
    'awaiting_decision',
  );
  assert.equal(planDelivery(current, [], 1).phase, 'eligible');
  assert.equal(
    planDelivery({ ...current, dependencies: [251] }, [], 1).phase,
    'waiting_dependencies',
  );
  assert.equal(planDelivery({ ...current, behind: true }, [], 1).reason, 'worker_unavailable');
});
test('audit leases expire and late reports cannot supersede a new claim', () => {
  const item = { ...current, reviewed: false };
  const task = planDelivery(item, [], 1).tasks[0]!;
  const claimed = transact(task, 'alice', 'claim', 0, 2);
  assert.throws(() => transact(claimed, 'bob', 'claim', 1, 3));
  const renewed = transact(claimed, 'alice', 'heartbeat', 1, 4);
  const next = transact(renewed, 'bob', 'claim', 1, renewed.until + 1);
  assert.throws(() => transact(next, 'alice', 'complete', 1, renewed.until + 2));
  assert.notEqual(planDelivery({ ...item, base: 'e'.repeat(40) }, [next], 5).tasks[0]?.id, task.id);
});
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { storage } from '../scripts/agent/delivery-store.mts';
import { classifyJobs } from '../scripts/agent/delivery.mts';
import { REQUIRED_CHECKS } from '../scripts/agent/queue.mts';
test('two writers racing a real bare Git remote cannot both claim one job', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'delivery-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  git('init', '-q', '--bare', 'remote.git');
  git('init', '-q');
  git('remote', 'add', 'origin', join(cwd, 'remote.git'));
  const db = storage(cwd);
  const tasks = planDelivery({ ...current, behind: true }, [], 1).tasks;
  db.save(db.load(), { tasks, requests: [] }, []);
  const a = db.load(),
    b = db.load();
  const claim = (actor: string) => ({
    tasks: [transact(tasks[0]!, actor, 'claim', 0, 2)],
    requests: [actor],
  });
  const won = db.save(a, claim('alice'), []);
  assert.throws(() => db.save(b, claim('bob'), []));
  const restart = storage(cwd).load();
  assert.equal(restart.data.tasks[0]?.owner, 'alice');
  assert.equal(db.save(restart, restart.data, []), won);
  assert.equal(git('ls-remote', '--heads', 'origin').trim().split('\n').length, 1);
});
test('four exact successful jobs required, no rework for infrastructure or queue gates', () => {
  const jobs = REQUIRED_CHECKS.map((name) => ({ name, conclusion: 'success' }));
  assert.equal(classifyJobs(jobs), 'passed');
  for (const conclusion of ['skipped', 'neutral', null, 'cancelled', 'failure']) {
    const ci = classifyJobs([...jobs.slice(1), { ...jobs[0], conclusion }]);
    assert.notEqual(ci, 'passed');
    assert.notEqual(planDelivery({ ...current, ci }, [], 1).phase, 'rework');
  }
  assert.equal(
    classifyJobs([...jobs, { name: 'Check agent PR contract', conclusion: 'failure' }]),
    'passed',
  );
});
import { reconcile } from '../scripts/agent/delivery-cli.mts';
import { admitted } from '../scripts/agent/delivery-github.mts';
import { evaluatePullRequest } from '../scripts/agent/pr-guard.mts';
test('native admission is bound to the reviewed revision and retains the environment gate', () => {
  const pr = {
    branch: 'codex/issue-197',
    body: 'Closes #197\n<!-- cospace-reviewed ' + current.head + ' -->',
    head: current.head,
    base: 'dev',
    author: 'worker',
    title: 'change',
    files: ['docs/agent-automation.md'],
    labels: ['agent:batch', 'agent:queued'],
    additions: 1,
    deletions: 0,
  };
  assert.equal(evaluatePullRequest(pr).ok, false);
  assert.equal(evaluatePullRequest(pr, admitted(current, current.head, true)).ok, true);
  assert.equal(admitted({ ...current, approved: false }, current.head, true), false);
  for (const patch of [
    { behind: true },
    { ci: 'pending' as const },
    { dependencies: [1] },
    { reviewed: false },
    { candidate: '' },
    { hold: true },
    { risk: 'unknown' },
  ]) {
    assert.equal(admitted({ ...current, ...patch }, current.head, false), false);
  }
  assert.equal(admitted(current, 'f'.repeat(40), true), false);
});
test('dispatch retries are idempotent, defects have evidence, stale reports fail', () => {
  const first = { ...current, reviewed: false };
  const initial = reconcile([first], { tasks: [], requests: [] }, 1);
  const claim = {
    actor: 'worker',
    action: 'claim',
    task: initial.data.tasks[0]!.id,
    attempt: 0,
    request: '123',
    evidence: '',
  };
  const accepted = reconcile([first], initial.data, 2, claim);
  assert.deepEqual(reconcile([first], accepted.data, 3, claim), accepted);
  assert.throws(() => reconcile([first], accepted.data, 4, { ...claim, action: 'release' }));
  const report = {
    ...claim,
    attempt: 1,
    request: '124',
    action: 'defect',
    evidence: 'https://github.com/example/project/issues/42',
  };
  assert.throws(() => reconcile([{ ...first, head: 'd'.repeat(40) }], accepted.data, 5, report));
  assert.equal(reconcile([first], accepted.data, 5, report).summary[0]?.phase, 'rework');
});
test('a confirmed defect survives a base move and a receipt, and retires on a new head', () => {
  const obs = { ...current, reviewed: false };
  const task = planDelivery(obs, [], 1).tasks[0]!;
  const claim = transact(task, 'alice', 'claim', 0, 2);
  const defect = transact(
    claim,
    'alice',
    'defect',
    1,
    3,
    'https://github.com/example/project/issues/42',
  );
  const changed = { ...current, base: 'd'.repeat(40) };
  assert.equal(planDelivery(changed, [defect], 4).phase, 'rework');
  assert.equal(
    planDelivery({ ...changed, head: 'e'.repeat(40), reviewed: false }, [defect], 5).actor,
    'audit',
  );
});
test('infrastructure reports stop after three failures without creating repairs', () => {
  const obs = { ...current, ci: 'infrastructure' as const };
  let job = planDelivery(obs, [], 1).tasks[0]!;
  for (let i = 0; i < 3; i++) {
    job = transact(job, 'agent', 'claim', i, 2 + i);
    job = transact(
      job,
      'agent',
      'infrastructure',
      i + 1,
      3 + i,
      'https://github.com/example/project/actions/runs/1',
    );
  }
  const plan = planDelivery(obs, [job], 10);
  assert.equal(plan.phase, 'infrastructure_blocked');
  assert.equal(
    plan.tasks.some((t) => t.kind === 'repair'),
    false,
  );
});

import { observeStable, SnapshotChanged } from '../scripts/agent/delivery-github.mts';
test('a label edit during observation retries once without accepting an unstable snapshot', () => {
  let reads = 0;
  const result = observeStable(() => {
    if (++reads === 1) throw new SnapshotChanged();
    return current;
  });
  assert.equal(result, current);
  assert.equal(reads, 2);
  assert.throws(
    () =>
      observeStable(() => {
        throw new SnapshotChanged();
      }),
    SnapshotChanged,
  );
  assert.throws(
    () =>
      observeStable(() => {
        throw Error('invalid evidence');
      }),
    /invalid evidence/,
  );
});
