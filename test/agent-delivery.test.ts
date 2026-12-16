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
import { admitted, github } from '../scripts/agent/delivery-github.mts';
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
    labels: ['agent:batch', 'agent:pr-open'],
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

test('approval evidence follows the latest gate suite after concurrent reruns', () => {
  const head = 'a'.repeat(40);
  const base = 'b'.repeat(40);
  const ciRun = {
    id: 12,
    head_sha: head,
    event: 'pull_request',
    run_attempt: 1,
    status: 'completed',
    conclusion: 'success',
    pull_requests: [{ number: 42, base: { sha: base }, head: { sha: head } }],
  };
  const gate = {
    id: 21,
    check_suite_id: 333,
    head_sha: head,
    event: 'pull_request',
    status: 'completed',
    conclusion: 'success',
    pull_requests: [{ number: 42, base: { sha: base }, head: { sha: head } }],
  };
  const approval = (id: number, suite: number, conclusion: string) => ({
    id,
    name: 'Check human approval',
    head_sha: head,
    app: { slug: 'github-actions' },
    conclusion,
    check_suite: { id: suite },
  });
  const execute = (_binary: string, args: string[]) => {
    const path = args.at(-1) ?? '';
    if (path.includes('/files?'))
      return JSON.stringify([[{ filename: 'packages/review-core/src/kernel.ts' }]]);
    if (path.includes('actions/workflows/ci.yml/runs?'))
      return JSON.stringify({ workflow_runs: [ciRun] });
    if (path.includes('/attempts/'))
      return JSON.stringify({
        total_count: REQUIRED_CHECKS.length,
        jobs: REQUIRED_CHECKS.map((name) => ({ name, conclusion: 'success' })),
      });
    if (path.includes('/check-runs?'))
      return JSON.stringify({
        check_runs: [
          approval(1, 111, 'success'),
          approval(2, 222, 'cancelled'),
          approval(3, 333, 'success'),
        ],
      });
    if (path.includes('actions/workflows/agent-approval.yml/runs?'))
      return JSON.stringify({ workflow_runs: [gate] });
    throw new Error('Unexpected operation ' + args.join(' '));
  };
  const client = github('owner/project', 'gh', execute);
  assert.equal(client.standaloneAdmission(42, head, base, ['risk:normal'], 1), true);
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

import { readState, select, confirmed } from '../scripts/agent/worker.mts';
import { development, available } from '../scripts/agent/delivery-intake.mts';
import { readFileSync, existsSync } from 'node:fs';
const planned = (number: number, scope = 'docs/**') => ({
  number,
  assigned: false,
  updated: 0,
  labels: ['agent:ready', 'risk:normal'],
  body: 'Priority: p1\nWrite-Scope: ' + JSON.stringify([scope]) + '\nExclusive-Resources: []',
});
test('adoption reserves existing PRs, holds, trackers and dependencies, with idempotent intake', () => {
  const list = {
    issues: [
      planned(1),
      planned(2),
      { ...planned(3), assigned: true },
      { ...planned(4), body: 'Blocked by #99' },
      ...['tracker', 'release:pending', 'agent:deferred', 'needs-human'].map((l, n) => ({
        ...planned(n + 5),
        labels: [...planned(1).labels, l],
      })),
    ],
    reserved: new Set([1]),
    completed: new Set<number>(),
  };
  const first = reconcile(
    [{ ...current, issue: 1, behind: true }],
    { tasks: [], requests: [] },
    1,
    undefined,
    list,
  );
  assert.deepEqual(
    first.data.tasks.map((t) => [t.kind, t.issue]),
    [
      ['sync', 1],
      ['develop', 2],
    ],
  );
  assert.deepEqual(
    reconcile([{ ...current, issue: 1, behind: true }], first.data, 2, undefined, list),
    first,
  );
  list.completed.add(99);
  assert.equal(development(list, [], 3).length, 2);
  list.reserved.add(2);
  assert.deepEqual(
    development(list, first.data.tasks, 4).map((t) => t.issue),
    [4],
  );
});
test('worker readback fences duplicate ownership, resource conflicts and superseded work', () => {
  const list = {
    issues: [planned(1), planned(2), planned(3, 'test/**')],
    reserved: new Set<number>(),
    completed: new Set<number>(),
  };
  const empty = { tasks: [], requests: [] };
  const now = Date.now();
  const tasks = development(list, [], now);
  const request = {
    action: 'claim',
    actor: 'worker',
    attempt: 0,
    evidence: '',
    request: 'first',
    task: tasks[0]!.id,
  };
  const first = reconcile([], empty, now, request, list);
  assert.throws(() =>
    reconcile([], first.data, now + 1, { ...request, request: 'second', task: tasks[1]!.id }, list),
  );
  const snapshot = {
    ...first.data,
    version: 1,
    summary: { available: tasks.map((t) => t.id), unavailable: [], rows: [] },
  };
  assert.throws(() => readState(snapshot));
  assert.throws(() => readState({ ...snapshot, adopted: true }));
  const data = readState({ ...snapshot, adopted: true, adoption: { actor: 230938498, run: 42 } });
  assert.equal(confirmed(data, request.task, 1).owner, 'worker');
  assert.throws(() => confirmed(data, request.task, 0));
  assert.equal(select(data, request.task), undefined);
  assert.equal(available(tasks[2]!, data.tasks, list.issues, now), true);
  list.issues[0]!.labels = ['agent:in-progress', 'risk:normal'];
  assert.equal(development(list, data.tasks, now)[0]?.owner, 'worker');
  list.issues[0]!.body += '\nchanged';
  assert.throws(() =>
    reconcile(
      [],
      data,
      now + 2,
      { ...request, action: 'heartbeat', attempt: 1, request: 'third' },
      list,
    ),
  );
});
test('verification, technical failure and exhausted reruns have separate actions', () => {
  assert.equal(planDelivery({ ...current, verification: true }, [], 1).actor, 'verify');
  assert.equal(admitted({ ...current, verification: true }, current.head, true), false);
  assert.equal(
    planDelivery({ ...current, ci: 'investigate', reviewed: false }, [], 1).actor,
    'investigate',
  );
  assert.equal(
    planDelivery({ ...current, ci: 'infrastructure', runAttempt: 3 }, [], 1).phase,
    'infrastructure_blocked',
  );
  assert.equal(planDelivery({ ...current, risk: 'unknown' }, [], 1).phase, 'paused');
  assert.equal(planDelivery({ ...current, ci: 'pending', reviewed: false }, [], 1).tasks.length, 0);
});
test('delivery has one writer, no queue selector and no branch code in reconciliation', () => {
  const read = (path: string) => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
  const workflow = read('.github/workflows/agent-delivery.yml');
  assert.match(workflow, /ref: dev/u);
  assert.match(workflow, /workflow_run:/u);
  assert.match(workflow, /schedule:/u);
  assert.doesNotMatch(workflow, /pull_request_target|COSPACE_DELIVERY/u);
  assert.equal(
    existsSync(new URL('../.github/workflows/agent-batch-advance.yml', import.meta.url)),
    false,
  );
  for (const name of ['approval', 'pr-guard', 'batch', 'queue', 'delivery-cli']) {
    assert.doesNotMatch(
      read('scripts/agent/' + name + '.mts'),
      /agent:(queued|syncing|merge-ready|awaiting-approval)|COSPACE_DELIVERY|promoteQueue/u,
    );
  }
});
import { refreshable } from '../scripts/agent/refresh-guard.mts';
test('guard refresh never replays a previous base, a later success, or a second failure', () => {
  const { pr, head, base } = current;
  const run = {
    id: 1,
    head_sha: head,
    event: 'pull_request',
    pull_requests: [{ number: pr, head: { sha: head }, base: { sha: base } }],
    conclusion: 'failure',
    run_attempt: 1,
  };
  assert.equal(refreshable([run], pr, head, base), 1);
  assert.equal(refreshable([run], pr, head, 'f'.repeat(40)), undefined);
  assert.equal(
    refreshable([run, { ...run, id: 2, conclusion: 'success' }], pr, head, base),
    undefined,
  );
  assert.equal(refreshable([{ ...run, run_attempt: 2 }], pr, head, base), undefined);
});
test('a verification receipt allows audit on just its candidate', () => {
  const obs = { ...current, verification: true, reviewed: false };
  const verify = planDelivery(obs, [], 1).tasks[0]!;
  const lease = transact(verify, 'worker', 'claim', 0, 2);
  const done = transact(
    lease,
    'worker',
    'complete',
    1,
    3,
    'https://github.com/example/project/issues/13',
  );
  assert.equal(planDelivery(obs, [done], 4).actor, 'audit');
  assert.equal(planDelivery({ ...obs, reviewed: true }, [done], 5).phase, 'eligible');
  assert.equal(planDelivery({ ...obs, base: 'e'.repeat(40) }, [done], 6).actor, 'verify');
});

test('the state writer is isolated behind read-only preflight and maintainer approval', () => {
  const workflow = readFileSync(
    new URL('../.github/workflows/agent-delivery.yml', import.meta.url),
    'utf8',
  );
  const writer = workflow.indexOf('  reconcile:\n');
  const before = workflow.slice(0, writer);
  assert.match(before, /  preflight:\n/u);
  assert.doesNotMatch(before, /secrets\.|create-github-app-token|actions: write/u);
  assert.match(before, /environment: agent-human-approval/u);
  assert.match(workflow.slice(writer), /environment: agent-delivery-writer/u);
  assert.doesNotMatch(workflow, /secrets\.DELIVERY_WRITER_/u);
  assert.match(workflow, /needs\.preflight\.outputs\.decision == 'write'/u);
  assert.match(workflow, /needs\.authorize\.result == 'success'/u);
  assert.ok(
    workflow.indexOf('delivery-cli.mts authorize') <
      workflow.indexOf('actions/create-github-app-token'),
  );
});

import { preflight, requireDecision } from '../scripts/agent/delivery-authorization.mts';
test('before adoption automatic events wait, workers cannot adopt, and authorization is run-specific', () => {
  const ledger = { tasks: [], requests: [] };
  const env = {
    GITHUB_ACTIONS: 'true',
    GITHUB_ACTOR: 'hanfang5057-byte',
    GITHUB_ACTOR_ID: '230938498',
    GITHUB_TRIGGERING_ACTOR: 'hanfang5057-byte',
    GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_REF: 'refs/heads/dev',
    GITHUB_RUN_ATTEMPT: '1',
    GITHUB_RUN_ID: '123',
    DELIVERY_ACTION: 'adopt',
  };
  for (const event of ['schedule', 'workflow_run', 'push', 'issues']) {
    assert.equal(preflight(ledger, { GITHUB_ACTIONS: 'true', GITHUB_EVENT_NAME: event }), 'wait');
    assert.throws(() => preflight(ledger, { ...env, GITHUB_EVENT_NAME: event }));
  }
  for (const patch of [
    { GITHUB_ACTOR: 'worker' },
    { GITHUB_ACTOR_ID: '10' },
    { GITHUB_TRIGGERING_ACTOR: 'worker' },
    { GITHUB_RUN_ATTEMPT: '2' },
    { GITHUB_REF: 'refs/heads/main' },
  ])
    assert.throws(() => preflight(ledger, { ...env, ...patch }));
  assert.equal(preflight(ledger, env), 'adopt');
  const decision = {
    state: 'approved',
    environments: [{ name: 'agent-human-approval' }],
    user: { id: 230938498, login: 'hanfang5057-byte' },
  };
  for (const invalid of [
    [],
    [decision, decision],
    [{ ...decision, state: 'rejected' }],
    [{ ...decision, user: { id: 10 } }],
    [{ ...decision, environments: [] }],
  ])
    assert.throws(() => requireDecision(env, () => invalid));
  assert.deepEqual(
    requireDecision(env, (path) => {
      assert.equal(path, 'actions/runs/123/approvals');
      return [decision];
    }),
    { run: 123, actor: 230938498 },
  );
  assert.equal(
    preflight(
      { ...ledger, adopted: true, adoption: { run: 123, actor: 230938498 } },
      { GITHUB_ACTIONS: 'true', DELIVERY_ACTION: 'claim' },
    ),
    'write',
  );
});

test('credential verification only allows a fresh maintainer dispatch and cannot reconcile', () => {
  const workflow = readFileSync(
    new URL('../.github/workflows/agent-delivery.yml', import.meta.url),
    'utf8',
  );
  const [delivery, verify] = workflow.split('\n  verify-credentials:\n');
  assert.ok(delivery && verify);
  assert.match(delivery, /inputs\.action != 'verify-credentials'/u);
  for (const requirement of [
    "github.event_name == 'workflow_dispatch'",
    "inputs.action == 'verify-credentials'",
    "github.ref == 'refs/heads/dev'",
    "github.actor_id == '230938498'",
    "github.triggering_actor == 'hanfang5057-byte'",
    'github.run_attempt == 1',
    'environment: agent-delivery-writer',
    'permission-contents: read',
    'secrets.LEDGER_ENV_APP_ID',
    'secrets.LEDGER_ENV_PRIVATE_KEY',
    'installation/repositories',
    'git/ref/heads/cospace-delivery-state',
  ])
    assert.ok(verify.includes(requirement), requirement);
  assert.doesNotMatch(
    verify,
    /checkout@|delivery-cli|git push|: write|--method|skip-token-revoke/u,
  );
});
