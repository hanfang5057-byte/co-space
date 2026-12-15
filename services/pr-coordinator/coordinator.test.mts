import test from 'node:test';
import assert from 'node:assert/strict';
import { run } from './replay.mts';

test('independent delivery while 251 waits, dependent stays blocked', async () => {
  const report = await run();
  assert.equal(report.waiting, 'awaiting_decision');
  assert.equal(report.independent, 'merged');
  assert.equal(report.dependent, 'waiting_dependencies');
  assert.equal(report.idle, 'worker_unavailable');
  assert.equal(report.writes, 0);
});

import { connect } from './store.mts';
import { randomUUID } from 'node:crypto';
import { empty, reconcile, work, decide, simulate, status } from './kernel.mts';
import { fixture, verify } from './replay.mts';
test('atomic claim and replay after reconnect', async () => {
  const url = process.env.SHADOW_DATABASE_URL;
  assert.ok(url);
  const branch = randomUUID();
  const db = await connect(url, branch);
  try {
    await db.transact('event', 1, (s, t) => reconcile(s, fixture(251), t));
    const jobs = await Promise.all(
      ['a', 'b'].map((actor) =>
        db.transact(actor, actor, (s, t) => work(s, actor, t, { kind: 'ci' })),
      ),
    );
    assert.equal(jobs.filter(Boolean).length, 1);
    const second = await connect(url, branch);
    try {
      assert.deepEqual(await second.transact('a', 'a', () => assert.fail()), jobs[0]);
      await assert.rejects(second.transact('a', 'different', () => null));
    } finally {
      await second.close();
    }
  } finally {
    await db.close();
  }
});
test('expired lease, heartbeat, bounded infrastructure retries', () => {
  const s = empty();
  reconcile(s, fixture(251), 1);
  const first = work(s, 'a', 2, { kind: 'ci' })!;
  assert.ok('id' in first);
  work(s, 'a', 3, first, first.id, true);
  assert.equal(status(s.prs[251]!, 30004).tasks[0]?.phase, 'expired');
  for (let i = 0; i < 3; i++) {
    const job = work(s, 'b', 30005, { kind: 'ci' })!;
    assert.ok('id' in job);
    assert.throws(() => work(s, 'a', 30006, first, first.id, true));
    work(s, 'b', 30006, { ...job, answer: { result: 'infra' } }, job.id);
  }
  assert.equal(status(s.prs[251]!, 30007).state, 'infrastructure_blocked');
});
test('approval expires on revision, policy or base change', () => {
  for (const patch of [{ head: 'c'.repeat(40) }, { policy: 'v2' }, { base: 'd'.repeat(40) }]) {
    const s = empty();
    reconcile(s, fixture(251), 1);
    verify(s, 251, 2);
    const id = s.prs[251]!.candidate!.id;
    for (const decision of ['pause', 'resume', 'approve'])
      decide(s, id, 'owner', { decision, rationale: 'review' }, 3);
    reconcile(s, { ...fixture(251), ...patch }, 4);
    assert.throws(() => simulate(s, 251, id, 5));
    assert.throws(() => decide(s, id, 'owner', { decision: 'approve', rationale: 'review' }, 5));
  }
});
test('only one simulation wins the base, even if the response is lost', () => {
  const s = empty();
  for (const n of [252, 254]) {
    reconcile(s, fixture(n), 1);
    verify(s, n, 2);
  }
  const a = s.prs[252]!.candidate!.id;
  const b = s.prs[254]!.candidate!.id;
  simulate(s, 252, a, 3, true);
  assert.throws(() => simulate(s, 254, b, 3));
  assert.throws(() => simulate(s, 252, a, 4));
  assert.equal(Object.keys(s.trees).length, 1);
});
test('rejection carries findings to a new audit', () => {
  const s = empty();
  reconcile(s, fixture(251), 1);
  verify(s, 251, 2);
  decide(
    s,
    s.prs[251]!.candidate!.id,
    'owner',
    {
      decision: 'reject',
      rationale: 'broken',
      finding: { path: 'a', line: 1, evidence: 'failure', criteria: 'pass' },
    },
    3,
  );
  assert.equal(status(s.prs[251]!, 4).state, 'rework');
  reconcile(s, { ...fixture(251), head: 'd'.repeat(40) }, 5);
  assert.throws(() => verify(s, 251, 6), /unresolved/);
});
import { server } from './adapter.mts';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
test('signed deliveries reconcile current state and idempotent HTTP claims', async () => {
  const db = await connect(process.env.SHADOW_DATABASE_URL!, randomUUID());
  const secret = randomUUID();
  const http = server({
    store: db,
    secret,
    repo: 'demo/repo',
    identity: (token) => (token === 'worker' ? { actor: 'w', role: 'ci' } : undefined),
    numbers: async () => [251],
    current: async () => fixture(251),
  });
  http.listen(0, '127.0.0.1');
  await once(http, 'listening');
  try {
    const addr = http.address();
    assert.ok(addr && typeof addr === 'object');
    const root = 'http://127.0.0.1:' + addr.port;
    const body = JSON.stringify({ repository: { full_name: 'demo/repo' } });
    const headers = {
      'x-github-event': 'pull_request',
      'x-github-delivery': randomUUID(),
      'x-hub-signature-256': 'invalid',
    };
    const deliver = () => fetch(root + '/events', { method: 'POST', headers, body });
    assert.equal((await deliver()).status, 403);
    headers['x-hub-signature-256'] =
      'sha256=' + createHmac('sha256', secret).update(body).digest('hex');
    assert.equal((await deliver()).status, 202);
    assert.equal((await deliver()).status, 202);
    const key = randomUUID();
    const claimTask = () =>
      fetch(root + '/tasks/claim', {
        method: 'POST',
        headers: { authorization: 'worker', 'idempotency-key': key },
        body: JSON.stringify({ kind: 'ci' }),
      });
    const first = await claimTask();
    assert.equal(first.status, 200);
    assert.deepEqual(await first.json(), await (await claimTask()).json());
    assert.equal((await db.read()).prs[251]?.tasks.length, 2);
  } finally {
    http.close();
    await db.close();
  }
});
test('wrong commit, missing and skipped checks cannot advance', () => {
  const s = empty();
  const f = fixture(252);
  reconcile(s, f, 1);
  const job = work(s, 'ci', 2, { kind: 'ci' })!;
  assert.ok('id' in job);
  for (const sha of [f.head, 'f'.repeat(40)]) {
    assert.throws(() =>
      work(
        s,
        'ci',
        3,
        {
          ...job,
          answer: { result: 'pass', sha, urls: ['https://example.org/'], resolved: [], checks: [] },
        },
        job.id,
      ),
    );
  }
  assert.equal(s.prs[252]?.candidate, undefined);
});
test('parallel simulations serialize in Postgres', async () => {
  const db = await connect(process.env.SHADOW_DATABASE_URL!, randomUUID());
  try {
    await db.transact('prepare', 1, (s, t) => {
      for (const n of [252, 254]) {
        reconcile(s, fixture(n), t);
        verify(s, n, t);
      }
    });
    const before = await db.read();
    const attempts = await Promise.allSettled(
      [252, 254].map((n) =>
        db.transact(String(n), n, (s, t) => simulate(s, n, before.prs[n]!.candidate!.id, t, true)),
      ),
    );
    assert.equal(attempts.filter((a) => a.status === 'fulfilled').length, 1);
    assert.equal(Object.keys((await db.read()).trees).length, 1);
  } finally {
    await db.close();
  }
});
