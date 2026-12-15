import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { executorSlots, covered, fields, lease, preview } from '../scripts/agent/parallel.mts';
import { plan } from '../scripts/agent/queue.mts';
import { batchClient, intake } from '../scripts/agent/batch.mts';
import { reports } from '../scripts/agent/report.mts';

function candidate(number: number, path: string, resources: string[] = []) {
  return {
    number,
    labels: ['agent:ready'],
    assigned: false,
    updated: 0,
    body: fields([path], resources).join('\n'),
  };
}
const items = [
  candidate(1, 'a/**', ['host']),
  candidate(2, 'a/b'),
  candidate(3, 'c', ['host']),
  candidate(4, 'd'),
  { ...candidate(5, 'e'), body: 'Blocked by #1' },
];
const tasks = plan(items, [], new Set(), 0, 10);
test('reservations skip overlaps, resources and unmet dependencies', () => {
  const result = preview(items, tasks, new Set(), 2);
  assert.deepEqual(
    result.groups[0]?.tasks.map((row) => row.issue),
    [1, 4],
  );
  assert.deepEqual(
    result.groups[0]?.skipped.map((row) => row.reason),
    ['path', 'resource'],
  );
  assert.deepEqual(result.blocked[0]?.waiting, [1]);
  assert.equal(preview(items, tasks, new Set(), 1).groups.length, 4);
  for (const invalid of [0, -1, 1.5, Infinity, NaN])
    assert.throws(() => preview(items, tasks, new Set(), invalid));
  assert.equal(covered(items[0]?.body ?? '', ['a/b', 'outside']), false);
  assert.equal(covered(items[0]?.body ?? '', ['a/b']), true);
});
test('intake round trips explicit empty resources and fails closed on ambiguity', () => {
  const issue = intake({
    area: 'docs',
    priority: 'p1',
    risk: 'low',
    title: 't',
    problem: 'p',
    expected: 'e',
    scope: 's',
    verification: 'v',
    dependencies: [9],
    acceptance: ['a'],
    exclusions: 'none',
    write_scope: ['a'],
    exclusive_resources: [],
  });
  assert.ok(covered(issue.body, ['a']));
  assert.match(issue.body, /Blocked by #9/u);
  for (const body of [
    '',
    issue.body + '\nWrite-Scope: []',
    'Write-Scope: ["a"]',
    'Write-Scope: ["a"]\nExclusive-Resources: null',
  ]) {
    assert.equal(covered(body, ['a']), false);
    const group = preview(
      [{ ...candidate(1, 'a'), body }, candidate(2, 'b')],
      tasks.slice(0, 2),
      new Set(),
      2,
    ).groups[0];
    assert.equal(group?.tasks.length, 1);
  }
  assert.throws(() => fields(['../outside'], []));
});
test('isolated dispatch overlaps two workers, retains successful work and excludes another owner', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'parallel-'));
  try {
    const owner = lease(dir, 'begin');
    assert.equal(typeof owner, 'string');
    assert.throws(() => lease(dir, 'begin'));
    assert.throws(() => lease(dir, 'end', 'other'));
    const group = preview(items, tasks, new Set(), 2).groups[0];
    assert.ok(group);
    const store = reports(dir);
    const report = store.start(group.tasks);
    let active = 0,
      peak = 0;
    const results = await Promise.allSettled(
      group.tasks.map(async (task) => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setImmediate(resolve));
        active--;
        if (task.issue === 1) throw new Error('isolated failure');
        return task.issue;
      }),
    );
    assert.equal(peak, 2);
    assert.deepEqual(
      results.map((row) => row.status),
      ['rejected', 'fulfilled'],
    );
    store.command([report.id, 'set', '1', 'failed', '-', '-', 'fail', 'unknown', '1', 'tests']);
    store.command([report.id, 'set', '4', 'working', '-', '-', 'pass', 'unknown', '0', 'unknown']);
    assert.ok(lease(dir, 'check', String(owner)));
    const saved = reports(dir).command([report.id, 'json']);
    assert.ok(typeof saved !== 'string');
    assert.equal(saved.items[0]?.repairs, 1);
    assert.equal(saved.items[1]?.tests, 'pass');
    lease(dir, 'end', String(owner));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
test('host capacity and user ceiling both constrain explicit requests', () => {
  assert.equal(executorSlots(undefined, {}), 1);
  assert.equal(executorSlots(undefined, { COSPACE_MAX_PARALLEL: '5' }), 1);
  assert.equal(executorSlots('4', {}), 4);
  const env = { COSPACE_EXECUTOR_SLOTS: '5', COSPACE_MAX_PARALLEL: '3' };
  assert.equal(executorSlots(undefined, env), 3);
  assert.equal(executorSlots('9', env), 3);
  assert.equal(executorSlots('1', env), 1);
  assert.equal(executorSlots('9', { COSPACE_EXECUTOR_SLOTS: '3' }), 3);
  for (const value of ['0', '-1', '1.5', '1e2', '', '9007199254740992']) {
    assert.throws(() => executorSlots(value, {}));
    assert.throws(() => executorSlots('2', { COSPACE_MAX_PARALLEL: value }));
    assert.throws(() => executorSlots('2', { COSPACE_EXECUTOR_SLOTS: value }));
  }
});
test('larger groups check paths and resources against later members and preserve skipped order', () => {
  const rows = [
    candidate(1, 'a'),
    candidate(2, 'b/**'),
    candidate(3, 'b/x'),
    candidate(4, 'c', ['host']),
    candidate(5, 'd', ['host']),
    candidate(6, 'e'),
    { ...candidate(7, 'f'), body: '' },
  ];
  const result = preview(rows, plan(rows, [], new Set(), 0, 50), new Set(), 5);
  assert.deepEqual(
    result.groups.map((group) => group.tasks.map((task) => task.issue)),
    [[1, 2, 4, 6], [3, 5], [7]],
  );
  assert.deepEqual(
    result.groups[0]?.skipped.map((row) => row.reason),
    ['path', 'resource', 'unknown'],
  );
});
test('dispatch adapts to capacity, releases CI slots and reconciles active reservations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-'));
  try {
    const rows = [...items.slice(0, 4), candidate(6, 'e'), candidate(7, 'f')].map((item) => ({
      ...item,
      labels: [{ name: 'agent:ready' }],
      assignees: [],
      updated_at: new Date().toISOString(),
    }));
    const environment: NodeJS.ProcessEnv = {
      COSPACE_EXECUTOR_SLOTS: '4',
      COSPACE_MAX_PARALLEL: '3',
    };
    let writes = 0;
    const client = batchClient(
      {
        pages: (_, path) => (path.startsWith('issues') ? rows : []),
        run: () => {
          writes++;
          return '';
        },
      },
      { reportDirectory: dir, environment },
    );
    const projection = client(['parallel', '6']);
    assert.ok(projection && typeof projection === 'object' && 'groups' in projection);
    assert.deepEqual(
      projection.groups[0]?.tasks.map((task) => task.issue),
      [1, 4, 6],
    );
    assert.equal(writes, 0);
    const report = client(['plan', '6', '--record']);
    assert.ok(report && typeof report === 'object' && 'id' in report);
    const id = String(report.id);
    const ids = (...args: string[]) => {
      const result = client(['dispatch', id, ...args]);
      assert.ok(Array.isArray(result));
      return result.map((row: unknown) => {
        assert.ok(row && typeof row === 'object' && 'issue' in row);
        return row.issue;
      });
    };
    assert.deepEqual(ids(), [1, 4, 6]);
    assert.deepEqual(ids('2'), [1, 4]);
    client(['report', id, 'set', '1', 'working', '-', '-', 'unknown', 'unknown', '0', 'unknown']);
    assert.deepEqual(ids(), [4, 6]);
    client(['report', id, 'set', '4', 'working', '-', '-', 'unknown', 'unknown', '0', 'unknown']);
    assert.deepEqual(ids(), [6]);
    environment.COSPACE_EXECUTOR_SLOTS = '1';
    assert.deepEqual(ids(), []);
    environment.COSPACE_EXECUTOR_SLOTS = '4';
    client(['report', id, 'set', '6', 'working', '-', '-', 'pass', 'unknown', '0', 'unknown']);
    assert.deepEqual(ids(), []);
    client(['report', id, 'set', '6', 'waiting', '66', '-', 'pass', 'waiting', '0', 'unknown']);
    assert.deepEqual(ids(), [7]);
    environment.COSPACE_MAX_PARALLEL = '2';
    client(['report', id, 'set', '1', 'failed', '-', '-', 'fail', 'unknown', '1', 'tests']);
    assert.deepEqual(ids(), [2]);
    const second = rows[1];
    assert.ok(second);
    second.body += ' changed';
    assert.deepEqual(ids(), [3]);
    const fourth = rows[3];
    assert.ok(fourth);
    fourth.body += ' changed';
    assert.throws(ids, /Reconcile/u);
    fourth.body = items[3]?.body ?? '';
    environment.COSPACE_MAX_PARALLEL = '4';
    client(['report', id, 'set', '2', 'working', '-', '-', 'unknown', 'unknown', '0', 'unknown']);
    second.body = items[1]?.body ?? '';
    client(['report', id, 'set', '3', 'working', '-', '-', 'unknown', 'unknown', '0', 'unknown']);
    assert.deepEqual(ids(), [7]);
    environment.COSPACE_EXECUTOR_SLOTS = '5';
    environment.COSPACE_MAX_PARALLEL = '5';
    client(['report', id, 'set', '1', 'working', '-', '-', 'unknown', 'unknown', '1', 'unknown']);
    assert.throws(ids, /conflicting active reservations/u);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('bounded selection looks past conflicts and CI releases reservations without polling', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'throughput-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rows = items.slice(0, 4).map((row) => ({
    ...row,
    labels: [{ name: 'agent:ready' }],
    assignees: [],
    updated_at: new Date().toISOString(),
  }));
  let calls = 0;
  const client = batchClient(
    {
      pages: (_, path) => {
        calls++;
        return path.startsWith('issues') ? rows : [];
      },
      run: () => '',
    },
    { reportDirectory: dir, environment: {} },
  );
  const result = client(['plan', '2', '--record', '2']);
  assert.ok(result && typeof result === 'object' && 'plan' in result);
  assert.deepEqual(
    result.plan.map((row) => row.issue),
    [1, 4],
  );
  const id = result.id;
  client(['report', id, 'set', '1', 'working', '11', '-', 'pass', 'unknown', '0', 'unknown']);
  const before = calls;
  assert.deepEqual(client(['dispatch', id, '1']), []);
  assert.equal(calls, before);
  client(['report', id, 'set', '1', 'working', '11', '-', 'pass', 'waiting', '0', 'unknown']);
  const report = reports(dir).command([id]);
  assert.ok(typeof report !== 'string');
  assert.equal(report.items[0]?.state, 'waiting');
  const next = client(['dispatch', id, '1']);
  assert.ok(Array.isArray(next) && next.length === 1);
});

test('schedule records contention and retry reserves only compatible bounded work', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'retry-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rows = items.slice(0, 2).map((row) => ({
    ...row,
    state: 'open',
    labels: [{ name: 'agent:ready' }],
    assignees: [],
    updated_at: new Date().toISOString(),
  }));
  const client = batchClient(
    {
      pages: (_, path) => (path.startsWith('issues') ? rows : []),
      run: (bin) => (bin === 'gh' ? JSON.stringify(rows[1]) : ''),
    },
    { reportDirectory: dir, environment: {} },
  );
  const result = client(['plan', '2', '--record', '2']);
  assert.ok(result && typeof result === 'object' && 'plan' in result);
  const id = result.id;
  const store = reports(dir);
  const read = () => {
    const report = store.command([id]);
    assert.ok(typeof report !== 'string');
    return report.items[1];
  };
  store.command([id, 'event', '1', 'start']);
  assert.deepEqual(client(['schedule', id, '2']), []);
  assert.equal(read()?.timing?.phase, 'blocked');
  const second = rows[1];
  assert.ok(second);
  second.labels = [{ name: 'agent:in-progress' }];
  store.command([id, 'event', '2', 'start']);
  store.command([id, 'event', '2', 'test-failed']);
  const retry = () => client(['retry', id, '2', '2', '-']);
  assert.equal(retry(), 'busy');
  assert.equal(read()?.repairs, 0);
  store.command([id, 'event', '1', 'submitted', '11']);
  assert.deepEqual(retry(), { issue: 2, repairs: 1 });
  store.command([id, 'event', '2', 'test-failed']);
  assert.deepEqual(retry(), { issue: 2, repairs: 2 });
  store.command([id, 'event', '2', 'test-failed']);
  assert.throws(retry, /not authorized/u);
  assert.match(String(store.command([id, 'summary'])), /"blocked":/u);
});

test('legacy recovery pins missing bodies once and serializes dispatch, claim and retry', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'legacy-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rows = [candidate(1, 'a'), candidate(2, 'b')].map((row) => ({
    ...row,
    state: 'open',
    labels: [{ name: 'agent:ready' }],
    assignees: [],
    updated_at: new Date().toISOString(),
  }));
  const first = rows[0];
  assert.ok(first);
  const client = batchClient(
    {
      pages: (_, path) => (path.startsWith('issues') ? rows : []),
      run: (_, args) => {
        if (args[0] === 'api') return JSON.stringify(first);
        if (args[1] === 'edit') first.labels = [{ name: 'agent:in-progress' }];
        return '';
      },
    },
    { reportDirectory: dir, environment: {} },
  );
  const store = reports(dir);
  const { id } = store.start(
    [1, 2].map((issue) => ({ issue, pr: 0, head: '', priority: 3, action: 'claim' })),
  );
  const dispatch = () => client(['dispatch', id, '3']);
  const recover = () => client(['recover', id]);
  recover();
  const selected = dispatch();
  assert.ok(Array.isArray(selected) && selected.length === 1);
  client(['claim', '1', '--report', id]);
  assert.throws(() => store.command([id, 'event', '2', 'start']));
  recover();
  assert.deepEqual(dispatch(), []);
  store.command([id, 'event', '1', 'test-failed']);
  store.command([id, 'event', '2', 'start']);
  const retry = () => client(['retry', id, '1', '3', '-']);
  assert.equal(retry(), 'busy');
  store.command([id, 'event', '2', 'test-failed']);
  assert.deepEqual(retry(), { issue: 1, repairs: 1 });
  store.command([id, 'event', '1', 'test-failed']);
  first.body += ' changed';
  recover();
  assert.throws(retry, /reservation/u);
});
