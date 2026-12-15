import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { covered, fields, lease, preview } from '../scripts/agent/parallel.mts';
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
  assert.throws(() => preview(items, tasks, new Set(), 3));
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
test('live dispatch fills one spare slot, honors the frozen snapshot and never repeats finished rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dispatch-'));
  try {
    const rows = items.slice(0, 4).map((item) => ({
      ...item,
      labels: [{ name: 'agent:ready' }],
      assignees: [],
      updated_at: new Date().toISOString(),
    }));
    let writes = 0;
    const client = batchClient(
      {
        pages: (_, path) => (path.startsWith('issues') ? rows : []),
        run: () => {
          writes++;
          return '';
        },
      },
      { reportDirectory: dir },
    );
    client(['parallel', '4']);
    assert.equal(writes, 0);
    const report = client(['plan', '4', '--record']);
    assert.ok(report && typeof report === 'object' && 'id' in report);
    const id = String(report.id);
    const ids = () => {
      const result = client(['dispatch', id, '2']);
      assert.ok(Array.isArray(result));
      return result.map((row: unknown) => {
        assert.ok(row && typeof row === 'object' && 'issue' in row);
        return row.issue;
      });
    };
    assert.deepEqual(ids(), [1, 4]);
    client(['report', id, 'set', '1', 'working', '-', '-', 'unknown', 'unknown', '0', 'unknown']);
    assert.deepEqual(ids(), [4]);
    client(['report', id, 'set', '4', 'working', '-', '-', 'unknown', 'unknown', '0', 'unknown']);
    assert.deepEqual(ids(), []);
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
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
