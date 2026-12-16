import { fingerprint } from '../scripts/agent/parallel.mts';
import { decodeReport, reports } from '../scripts/agent/report.mts';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { batchClient, intake } from '../scripts/agent/batch.mts';
import {
  NON_TECHNICAL_CHECKS,
  plan,
  REQUIRED_CHECKS,
  technicalStatus,
} from '../scripts/agent/queue.mts';
import { evaluatePullRequest } from '../scripts/agent/pr-guard.mts';
import type { SyncResult } from '../scripts/agent/worktree.mts';

const request = {
  title: 'Fix sync',
  area: 'extension',
  priority: 'p1',
  risk: 'normal',
  dependencies: [],
  acceptance: ['Persists after restart'],
  problem: 'Lost state',
  expected: 'Keep state',
  scope: 'Storage',
  exclusions: 'UI',
  verification: 'Check storage',
};
const checks = [
  'Verify workspace (ubuntu-latest, Node 24)',
  'Verify Rust Companion (ubuntu-latest)',
  'Minimum Rust version (1.85)',
  'DSH on its declared Node floor',
].map((name) => ({ name, conclusion: 'SUCCESS' }));
test('intake validates the handoff and dependencies wait for actual completion', () => {
  assert.throws(() => intake({ ...request, acceptance: [] }));
  assert.throws(() => intake({ ...request, dependencies: [-1] }));
  const dependent = {
    ...intake({ ...request, dependencies: [7] }),
    number: 9,
    updated: 0,
    assigned: false,
  };
  const free = { ...intake(request), number: 10, updated: 0, assigned: false };
  assert.ok(dependent.labels.includes('agent:deferred'));
  const list = [
    dependent,
    free,
    { ...free, number: 11, assigned: true },
    { ...free, number: 12, labels: ['tracker', 'agent:ready'] },
  ];
  assert.deepEqual(
    plan(list, [], new Set(), 1, 3).map((i) => i.issue),
    [10],
  );
  assert.deepEqual(
    plan(list, [], new Set([7]), 1, 1).map((i) => i.issue),
    [9],
  );
  assert.throws(() => plan(list, [], new Set(), 1, 0));
});
test('technical gate requires every technical check, excluding contract and approval', () => {
  assert.equal(technicalStatus(checks.slice(1), 'MERGEABLE', 'BLOCKED', ''), 'wait');
  assert.equal(technicalStatus(checks, 'UNKNOWN', 'UNKNOWN', ''), 'wait');
  assert.equal(technicalStatus(checks, 'CONFLICTING', 'DIRTY', ''), 'conflict');
  assert.equal(technicalStatus(checks, 'MERGEABLE', 'BEHIND', ''), 'conflict');
  assert.equal(technicalStatus(checks, 'MERGEABLE', 'BLOCKED', 'CHANGES_REQUESTED'), 'changes');
  assert.equal(
    technicalStatus(
      [...checks, { name: 'Check agent PR contract', conclusion: 'FAILURE' }],
      'MERGEABLE',
      'BLOCKED',
      '',
    ),
    'review',
  );
  assert.equal(
    technicalStatus(
      [
        ...checks,
        { name: 'Check agent PR contract', conclusion: 'FAILURE' },
        { name: 'Check human approval', conclusion: 'PENDING' },
        { name: 'Classify approval requirement', conclusion: 'SUCCESS' },
      ],
      'MERGEABLE',
      'BLOCKED',
      '',
    ),
    'review',
  );
});

test('every merge-time workflow check name stays excluded from technical review', () => {
  const workflows = [
    readFileSync(new URL('../.github/workflows/agent-pr-guard.yml', import.meta.url), 'utf8'),
    readFileSync(new URL('../.github/workflows/agent-approval.yml', import.meta.url), 'utf8'),
  ].join('\n');
  for (const name of NON_TECHNICAL_CHECKS)
    assert.ok(workflows.includes('name: ' + name), `Workflow check ${name} is missing`);
});

test('isolated batch runs intake, claim, CI repair, review repair and human handoff without merge', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'batch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'input.json');
  writeFileSync(file, JSON.stringify(request));
  const issue = {
    number: 42,
    assignees: [],
    updated_at: new Date().toISOString(),
    state: 'open',
    labels: new Set<string>(),
    body: '',
  };
  const repo = { full_name: 'owner/project' };
  const pr = {
    number: 47,
    state: 'open',
    draft: false,
    head: { sha: 'a'.repeat(40), ref: 'codex/issue-42', repo },
    base: { ref: 'dev', repo },
    body: 'Closes #42',
    user: { login: 'owner' },
    labels: new Set<string>(),
  };
  const apiRow = (row: typeof issue | typeof pr) => ({
    ...row,
    labels: [...row.labels].map((name) => ({ name })),
  });
  let created = false;
  let opened = false;
  let failing = true;
  const cmd = batchClient(
    {
      pages: (_, route) =>
        route.startsWith('issues?') ? (created ? [apiRow(issue)] : []) : opened ? [apiRow(pr)] : [],
      run: (bin, args) => {
        assert.equal(bin, 'gh');
        const [kind, op, id] = args;
        const option = (name: string) =>
          args.includes(name) ? (args[args.indexOf(name) + 1] ?? '') : '';
        if (kind === 'issue' && op === 'create') {
          issue.labels = new Set(option('--label').split(','));
          issue.body = option('--body');
          created = true;
          return '#42';
        }
        if (op === 'edit') {
          const row = kind === 'pr' ? pr : issue;
          assert.equal(String(row.number), id);
          for (const name of option('--remove-label').split(',')) row.labels.delete(name);
          for (const name of option('--add-label').split(',').filter(Boolean)) row.labels.add(name);
          return '';
        }
        if (kind === 'api' && op?.endsWith('issues/42')) return JSON.stringify(apiRow(issue));
        if (kind === 'api' && op?.endsWith('pulls/47')) {
          if (args.includes('PATCH')) pr.body = option('-f').slice(5);
          return JSON.stringify(apiRow(pr));
        }
        if (kind === 'pr' && op === 'view')
          return JSON.stringify({
            headRefOid: pr.head.sha,
            mergeable: 'MERGEABLE',
            mergeStateStatus: 'BLOCKED',
            statusCheckRollup: failing ? [{ name: 'unit', conclusion: 'FAILURE' }] : checks,
          });
        throw new Error('Unexpected operation ' + args.join(' '));
      },
    },
    {
      reportDirectory: dir,
      readEvidence: (_issue, head) => ({
        head,
        base: 'd'.repeat(40),
        patch: 'e'.repeat(64),
        files: [],
      }),
    },
  );
  assert.equal(cmd(['create', file, '--apply']), '#42');
  assert.deepEqual(cmd(['plan']), [{ issue: 42, pr: 0, head: '', action: 'claim', priority: 1 }]);
  const store = reports(dir);
  const { id } = store.start([
    { issue: 42, pr: 0, head: '', priority: 1, action: 'claim', digest: fingerprint(issue.body) },
  ]);
  const read = () => decodeReport(store.command([id])).items[0];
  const tracking = ['--report', id];
  cmd(['claim', '42', ...tracking]);
  assert.equal(read()?.state, 'working');
  store.command([id, 'event', '42', 'testing']);
  assert.equal(read()?.timing?.phase, 'testing');
  store.command([id, 'event', '42', 'tested']);
  assert.throws(() => cmd(['claim', '42']));
  opened = true;
  const step = (action: string, ...rest: string[]) =>
    cmd([action, '42', '47', pr.head.sha, ...rest, ...tracking]);
  step('submit');
  assert.equal(read()?.state, 'waiting');
  assert.equal(step('advance', '0'), 'investigate');
  assert.equal(step('repair', '0', 'ci'), 'agent:changes-requested');
  assert.ok(pr.labels.has('agent:changes-requested'));
  assert.equal(read()?.firstCI, 'fail');
  const retry = () => cmd(['retry', id, '42', '1', pr.head.sha]);
  assert.throws(() => cmd(['retry', id, '42', '1', 'f'.repeat(40)]));
  assert.deepEqual(retry(), { issue: 42, repairs: 1 });
  assert.throws(retry);
  failing = false;
  pr.head.sha = 'b'.repeat(40);
  step('submit');
  store.command([id, 'finish']);
  assert.throws(() => step('advance', '1'));
  cmd(['recover', id]);
  assert.equal(read()?.repairs, 1);
  assert.equal(read()?.firstCI, 'fail');
  pr.head.sha = 'f'.repeat(40);
  assert.throws(() => step('advance', '1'));
  pr.head.sha = 'b'.repeat(40);
  assert.equal(step('advance', '1'), 'review');
  assert.equal(step('repair', '1', 'changes'), 'agent:changes-requested');
  assert.deepEqual(retry(), { issue: 42, repairs: 2 });
  pr.head.sha = 'c'.repeat(40);
  step('submit');
  assert.equal(step('advance', '2'), 'review');
  assert.equal(read()?.timing?.phase, 'review');
  assert.throws(() => step('pass', file));
  writeFileSync(
    file,
    JSON.stringify({
      head: pr.head.sha,
      issue: 42,
      verdict: 'pass',
      base: 'd'.repeat(40),
      patch: 'e'.repeat(64),
      acceptance: 'Restart persisted',
      tests: 'Storage passed',
      failurePaths: 'Rollback verified',
      risks: 'No schema changes',
    }),
  );
  assert.equal(step('pass', file), 'reviewed');
  assert.equal(read()?.state, 'reviewed');
  store.command([id, 'finish']);
  assert.throws(() => cmd(['recover', id]));
  assert.equal(read()?.firstCI, 'fail');
  assert.equal(read()?.reviewedHead, pr.head.sha);
  tracking.length = 0;
  assert.match(pr.body, /\*\*reviewedBase\*\*\nd{40}/u);
  assert.match(pr.body, /\*\*patchFingerprint\*\*\ne{64}/u);
  assert.ok(pr.labels.has('agent:pr-open'));
  assert.deepEqual(cmd(['plan']), []);
  const guard = (admission = false, labels = [...pr.labels]) =>
    evaluatePullRequest(
      {
        author: 'owner',
        base: 'dev',
        head: pr.head.sha,
        branch: pr.head.ref,
        body: pr.body,
        labels,
        title: 'Sync',
        files: ['test/sample.ts'],
        additions: 5,
        deletions: 1,
      },
      admission,
    );
  assert.equal(guard(true).ok, true);
  assert.equal(guard().ok, false);
  pr.head.sha = 'd'.repeat(40);
  assert.equal(guard().ok, false);
  assert.deepEqual(cmd(['plan']), [
    { issue: 42, pr: 47, head: pr.head.sha, action: 'repair', priority: 1 },
  ]);
  step('submit');
  assert.throws(() => step('pass', file));
  assert.equal(step('repair', '2', 'changes'), 'agent:deferred');
  assert.ok(issue.labels.has('agent:deferred'));
  assert.equal(issue.state, 'open');
  assert.equal(pr.state, 'open');
});

test('recover interrupted PR registration and prevent deferred work starving fresh issues', () => {
  const issue = {
    number: 12,
    body: '',
    labels: ['agent:in-progress'],
    assigned: false,
    updated: 0,
  };
  const pr = {
    number: 88,
    branch: 'codex/issue-12',
    body: 'Closes #12',
    labels: [],
    head: 'a'.repeat(40),
    author: 'owner',
    draft: false,
    stale: false,
  };
  assert.equal(plan([issue], [pr], new Set(), 7200001, 1)[0]?.pr, 88);
  const deferred = { ...issue, labels: ['agent:deferred'] };
  const ready = { ...issue, number: 13, labels: ['agent:ready'] };
  assert.equal(plan([deferred, ready], [], new Set(), 7200001, 1)[0]?.issue, 13);
});

interface QueuePr {
  number: number;
  branch: string;
  head: string;
  body: string;
  labels: string[];
  draft: boolean;
  mergeState: string;
  checks: { name: string; conclusion: string }[];
  files: string[];
  comments: string[];
}
interface QueueIssueRow {
  number: number;
  state: string;
  labels: string[];
  body: string;
}
function queueFixture() {
  const repo = { full_name: 'owner/project' };
  const issues = new Map<number, QueueIssueRow>();
  const prs: QueuePr[] = [];
  const green = [
    'Verify workspace (ubuntu-latest, Node 24)',
    'Verify Rust Companion (ubuntu-latest)',
    'Minimum Rust version (1.85)',
    'DSH on its declared Node floor',
  ].map((name) => ({ name, conclusion: 'SUCCESS' }));
  const addIssue = (number: number, priority: number, labels: string[] = [], body?: string) => {
    issues.set(number, {
      number,
      state: 'open',
      labels,
      body: body ?? 'Priority: p' + priority + '\n\n## Problem\nx',
    });
  };
  const addPull = (
    number: number,
    issue: number,
    state = 'agent:pr-open',
    overrides: Partial<QueuePr> = {},
  ) => {
    const head = 'a'.repeat(36) + number.toString(16).padStart(4, '0');
    const pull: QueuePr = {
      number,
      branch: 'codex/issue-' + issue,
      head,
      body: 'Closes #' + issue + '\n<!-- cospace-reviewed ' + head + ' -->',
      labels: ['agent:batch', state],
      draft: false,
      mergeState: 'CLEAN',
      checks: [...green, { name: 'Check human approval', conclusion: 'SUCCESS' }],
      files: ['packages/review-core/src/kernel.ts'],
      comments: [],
      ...overrides,
    };
    prs.push(pull);
    return pull;
  };
  const apiLabels = (labels: string[]) => labels.map((name) => ({ name }));
  const run = (bin: string, args: string[]) => {
    if (bin !== 'gh') throw new Error('Unexpected binary');
    const [kind, op] = args;
    const option = (name: string) =>
      args.includes(name) ? (args[args.indexOf(name) + 1] ?? '') : '';
    if (kind === 'api') {
      const route = (op ?? '').replace('repos/{owner}/{repo}/', '');
      const issueMatch = /^issues\/(\d+)$/u.exec(route);
      if (issueMatch) {
        const row = issues.get(Number(issueMatch[1]));
        if (!row) throw new Error('Missing issue');
        return JSON.stringify({
          ...row,
          labels: apiLabels(row.labels),
          updated_at: new Date().toISOString(),
          assignees: [],
        });
      }
      const filesMatch = /^pulls\/(\d+)\/files\?/u.exec(route);
      if (filesMatch) {
        const row = prs.find((entry) => entry.number === Number(filesMatch[1]));
        if (!row) throw new Error('Missing pull request');
        return JSON.stringify(row.files.map((filename) => ({ filename })));
      }
      const pullMatch = /^pulls\/(\d+)$/u.exec(route);
      if (pullMatch) {
        const row = prs.find((entry) => entry.number === Number(pullMatch[1]));
        if (!row) throw new Error('Missing pull request');
        if (args.includes('PATCH')) {
          const patch = option('-f');
          if (patch.startsWith('body=')) row.body = patch.slice('body='.length);
        }
        return JSON.stringify({
          ...row,
          state: 'open',
          auto_merge: null,
          head: { ref: row.branch, sha: row.head, repo },
          base: { ref: 'dev', sha: '0'.repeat(40), repo },
          labels: apiLabels(row.labels),
        });
      }
      const commentsMatch = /^issues\/(\d+)\/comments\?/u.exec(route);
      if (commentsMatch) {
        const row = prs.find((entry) => entry.number === Number(commentsMatch[1]));
        if (!row) throw new Error('Missing pull request');
        return JSON.stringify(row.comments.map((body) => ({ body })));
      }
      throw new Error('Unexpected API route ' + route);
    }
    if (kind !== 'pr') throw new Error('Unexpected command');
    const pull = prs.find((entry) => entry.number === Number(args[2]));
    if (!pull) throw new Error('Missing pull request');
    if (op === 'view')
      return JSON.stringify({
        headRefOid: pull.head,
        mergeable: pull.mergeState === 'CONFLICTING' ? 'CONFLICTING' : 'MERGEABLE',
        mergeStateStatus: pull.mergeState,
        reviewDecision: '',
        statusCheckRollup: pull.checks,
      });
    if (op === 'edit') {
      const removed = option('--remove-label');
      if (removed) pull.labels = pull.labels.filter((label) => label !== removed);
      const added = option('--add-label');
      if (added)
        for (const label of added.split(','))
          if (!pull.labels.includes(label)) pull.labels.push(label);
      return '';
    }
    if (op === 'comment') {
      pull.comments.push(option('--body'));
      return '';
    }
    throw new Error('Unexpected pull command');
  };
  const page = (bin: string, route: string) => {
    if (bin !== 'gh') throw new Error('Unexpected binary');
    if (route === 'issues?state=open')
      return [...issues.values()].map((row) => ({
        ...row,
        labels: apiLabels(row.labels),
        updated_at: new Date().toISOString(),
        assignees: [],
      }));
    if (route === 'pulls?base=dev&state=open')
      return prs.map((pull) => ({
        number: pull.number,
        state: 'open',
        draft: pull.draft,
        head: { ref: pull.branch, sha: pull.head, repo },
        base: { ref: 'dev', repo },
        body: pull.body,
        user: { login: 'owner' },
        title: 'queue test',
        labels: apiLabels(pull.labels),
      }));
    throw new Error('Unexpected page ' + route);
  };
  return { transport: { run, page }, issues, prs, addIssue, addPull, green };
}
test('fixed report resumes with every item, absolute retries and the first CI outcome', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = reports(dir);
  assert.ok(store.start([]).endedAt);
  const plan = [1, 2, 3, 4].map((issue) => ({
    issue,
    pr: 0,
    head: '',
    priority: 1,
    action: 'claim',
    body: '/secret',
  }));
  const { id } = store.start(plan);
  const set = (...args: string[]) => reports(dir).command([id, 'set', ...args]);
  set('1', 'working', '8', '-', 'pass', 'fail', '0', 'ci');
  const waiting = ['1', 'waiting', '8', '-', 'pass', 'waiting', '1', 'unknown'];
  set(...waiting);
  set(...waiting);
  set('2', 'deferred', '-', '-', 'fail', 'unknown', '2', 'limit');
  set('3', 'failed', '-', '-', 'fail', 'unknown', '0', 'tests');
  assert.throws(() => store.command([id, 'finish']));
  const read = () => decodeReport(reports(dir).command([id]));
  assert.equal(read().endedAt, null);
  assert.deepEqual(
    read().items.map((i) => i.state),
    ['waiting', 'deferred', 'failed', 'planned'],
  );
  assert.equal(read().items[0]?.repairs, 1);
  assert.doesNotMatch(readFileSync(join(dir, id + '.json'), 'utf8'), /secret/u);
  set('4', 'waiting', '9', '-', 'pass', 'waiting', '0', 'unknown');
  const head = 'a'.repeat(40);
  const delivered = (state: string) => set('1', state, '8', head, 'pass', 'pass', '1', 'unknown');
  delivered('ready');
  const end = store.command([id, 'finish']);
  assert.deepEqual(store.command([id, 'finish']), end);
  assert.equal(read().items[0]?.firstCI, 'fail');
  const summary = String(store.command([id, 'summary']));
  for (const row of read().items) {
    const line = summary.split('\n').find((s) => s.startsWith('#' + row.issue + ' ')) ?? '';
    for (const part of [
      row.state,
      'repairs ' + row.repairs,
      'CI ' + row.ci,
      'tests ' + row.tests,
      'reason ' + row.reason,
      row.reviewedHead ?? 'unknown',
    ])
      assert.ok(line.includes(part));
  }
  delivered('merged');
  assert.equal(read().items[0]?.state, 'merged');
  delivered('published');
  assert.equal(read().items[0]?.state, 'published');
  assert.throws(() => delivered('ready'));
});
test('invalid updates, missing rows and storage failures cannot manufacture a pass', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sample = decodeReport(
    JSON.parse(readFileSync(new URL('../docs/agent-report-v1.json', import.meta.url), 'utf8')),
  );
  assert.throws(() => decodeReport({ ...sample, version: 2 }));
  assert.throws(() => decodeReport({ ...sample, items: [] }));
  const store = reports(dir);
  const report = store.start(sample.plan);
  assert.throws(() =>
    store.command([report.id, 'set', '1', 'ready', '3', '-', 'unknown', 'unknown', '0', 'unknown']),
  );
  assert.throws(() =>
    store.command([report.id, 'set', '1', 'failed', '3', '-', 'fail', 'unknown', '0', '/secret']),
  );
  assert.deepEqual(store.command([report.id]), report);
  assert.throws(() => reports(join(dir, report.id + '.json')).start([]));
  assert.throws(() => store.command(['../secret']));
});

test('the report records a reviewed pull request waiting for handoff', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = reports(dir);
  const head = 'a'.repeat(40);
  const { id } = store.start([{ issue: 1, pr: 5, head, priority: 1, action: 'review' }]);
  const read = () => decodeReport(reports(dir).command([id]));
  reports(dir).command([id, 'set', '1', 'reviewed', '5', head, 'pass', 'pass', '0', 'unknown']);
  assert.equal(read().items[0]?.state, 'reviewed');
  store.command([id, 'finish']);
  assert.ok(read().endedAt);
  assert.throws(() =>
    store.command([id, 'set', '1', 'merged', '5', head, 'pass', 'pass', '0', 'unknown']),
  );
});

test('a behind head syncs once, records the decision and stops on conflict, race or limit', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'sync-report-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { transport, addIssue, addPull } = queueFixture();
  addIssue(1, 1, ['agent:pr-open']);
  const pull = addPull(201, 1, 'agent:pr-open', { mergeState: 'BEHIND' });
  const head = pull.head;
  let expectedHead = head;
  const cmd = batchClient(
    { run: transport.run, pages: (_bin: string, route: string) => transport.page('gh', route) },
    {
      reportDirectory: dir,
      checkSync: () => {},
      sync: (issue, expected) => {
        assert.equal(issue, 1);
        assert.equal(expected, expectedHead);
        if (outcome.action === 'synced' && outcome.head) pull.head = outcome.head;
        return outcome;
      },
    },
  );
  let outcome: SyncResult = {
    action: 'synced',
    previousHead: head,
    head: 'b'.repeat(40),
    base: 'c'.repeat(40),
    previousBase: 'd'.repeat(40),
    dev: 'e'.repeat(40),
    patch: 'f'.repeat(64),
    previousPatch: 'f'.repeat(64),
    patchChanged: false,
    scope: 'auto',
  };
  assert.equal(cmd(['advance', '1', '201', head, '0']), 'behind');
  assert.ok(pull.labels.includes('agent:pr-open'));
  const store = reports(dir);
  const { id } = store.start([{ issue: 1, pr: 201, head, priority: 1, action: 'review' }]);
  store.command([id, 'event', '1', 'submitted', '201', head]);
  assert.deepEqual(cmd(['sync', '1', '201', head, '--report', id]), outcome);
  assert.equal(decodeReport(store.command([id])).items[0]?.submittedHead, outcome.head);
  assert.ok(pull.labels.includes('agent:pr-open'));
  assert.ok(!pull.labels.includes('agent:review'));
  assert.match(pull.comments.at(-1) ?? '', /cospace-sync/u);
  assert.match(pull.comments.at(-1) ?? '', /review scope is auto/u);

  const limited = addPull(204, 1, 'agent:pr-open', { mergeState: 'BEHIND' });
  limited.comments.push('<!-- cospace-sync ' + limited.head + ' ' + limited.head + ' race -->');
  limited.comments.push('<!-- cospace-sync ' + limited.head + ' ' + limited.head + ' race -->');
  expectedHead = limited.head;
  assert.deepEqual(cmd(['sync', '1', '204', limited.head]), {
    action: 'limit',
    head: limited.head,
    attempts: 2,
  });

  const conflict = addPull(202, 1, 'agent:pr-open', { mergeState: 'BEHIND' });
  expectedHead = conflict.head;
  outcome = { action: 'conflict', previousHead: conflict.head, base: 'c'.repeat(40) };
  assert.deepEqual(cmd(['sync', '1', '202', conflict.head]), outcome);
  assert.ok(conflict.labels.includes('agent:conflict'));
  assert.ok(!conflict.labels.includes('agent:pr-open'));

  const raced = addPull(203, 1, 'agent:pr-open', { mergeState: 'BEHIND' });
  expectedHead = raced.head;
  outcome = { action: 'race', previousHead: raced.head, base: 'c'.repeat(40) };
  assert.deepEqual(cmd(['sync', '1', '203', raced.head]), outcome);
  assert.match(raced.comments.at(-1) ?? '', /No push was made/u);
  assert.ok(raced.labels.includes('agent:pr-open'));
});

function readinessFixture() {
  const head = 'a'.repeat(40);
  const base = 'b'.repeat(40);
  const green = [
    ...REQUIRED_CHECKS.map((name) => ({ name, conclusion: 'SUCCESS' })),
    { name: 'Check agent PR contract', conclusion: 'SUCCESS' },
    { name: 'Check human approval', conclusion: 'SUCCESS' },
  ];
  const state = {
    branch: 'codex/issue-42',
    body: 'Closes #42\n\n<!-- cospace-reviewed ' + head + ' -->',
    approved: true,
    moved: false,
    ci: true,
    green,
    draft: false,
    merged: false,
    prState: 'open',
    mergeState: 'CLEAN',
    unresolved: 0,
    labels: ['agent:batch', 'agent:pr-open'],
  };
  const run = (bin: string, args: string[]) => {
    assert.equal(bin, 'gh');
    const path = args.at(-1) ?? '';
    const workflow = {
      id: 5,
      check_suite_id: 777,
      head_sha: head,
      event: 'pull_request',
      run_attempt: 1,
      status: 'completed',
      conclusion: 'success',
      pull_requests: [{ number: 88, base: { sha: base }, head: { sha: head } }],
    };
    if (path.includes('/files?')) return JSON.stringify([[{ filename: 'AGENTS.md' }]]);
    if (path.includes('actions/workflows/')) return JSON.stringify({ workflow_runs: [workflow] });
    if (path.includes('/attempts/'))
      return JSON.stringify({
        total_count: 4,
        jobs: REQUIRED_CHECKS.map((name) => ({
          name,
          conclusion: state.ci ? 'success' : 'failure',
        })),
      });
    if (path.includes('/check-runs?'))
      return JSON.stringify({
        check_runs: [
          {
            id: 1,
            name: 'Check human approval',
            head_sha: head,
            app: { slug: 'github-actions' },
            conclusion: 'success',
            check_suite: { id: 777 },
          },
        ],
      });
    if (path.endsWith('/approvals'))
      return JSON.stringify([
        state.approved
          ? [
              {
                state: 'approved',
                user: { id: 230938498 },
                environments: [{ name: 'agent-human-approval' }],
              },
            ]
          : [],
      ]);
    if (args[0] === 'api' && args[1]?.includes('/pulls/88'))
      return JSON.stringify({
        number: 88,
        state: state.prState,
        merged: state.merged,
        draft: state.draft,
        user: { login: 'owner' },
        changed_files: 1,
        base: { sha: base, ref: 'dev', repo: { full_name: 'owner/project' } },
        head: {
          ref: state.branch,
          sha: head,
          repo: { full_name: 'owner/project' },
        },
        body: state.body,
        labels: state.labels.map((name) => ({ name })),
      });
    if (args[0] === 'api' && args[1] === 'graphql')
      return JSON.stringify({
        data: {
          repository: {
            pullRequest: {
              reviewThreads: { nodes: state.unresolved ? [{ isResolved: false }] : [] },
            },
          },
        },
      });
    if (args[0] === 'api' && args[1]?.includes('/issues/42'))
      return JSON.stringify({ labels: [{ name: 'agent:pr-open' }] });
    if (args[0] === 'pr' && args[1] === 'view')
      return JSON.stringify({
        headRefOid: state.moved ? 'f'.repeat(40) : head,
        mergeable: 'MERGEABLE',
        mergeStateStatus: state.mergeState,
        reviewDecision: '',
        statusCheckRollup: green,
      });
    throw new Error('Unexpected operation ' + args.join(' '));
  };
  return { cmd: batchClient({ run, pages: () => [] }, { admission: () => true }), state };
}

test('readiness answers the draft CLEAN case and every blocking dimension', () => {
  const { cmd, state } = readinessFixture();
  const read = () =>
    cmd(['readiness', '88']) as {
      ready: boolean;
      link: string;
      blockers: { code: string }[];
    };
  assert.equal(read().ready, true);
  assert.equal(read().link, 'https://github.com/owner/project/pull/88');
  state.draft = true;
  assert.deepEqual(
    read().blockers.map((blocker) => blocker.code),
    ['draft'],
  );
  state.draft = false;
  state.mergeState = 'BEHIND';
  assert.deepEqual(
    read().blockers.map((blocker) => blocker.code),
    ['behind'],
  );
  state.mergeState = 'CLEAN';
  state.prState = 'closed';
  state.merged = true;
  assert.deepEqual(
    read().blockers.map((blocker) => blocker.code),
    ['merged', 'delivery'],
  );
  state.prState = 'open';
  state.merged = false;
  state.labels = ['agent:batch', 'agent:pr-open', 'needs-human'];
  assert.deepEqual(
    read().blockers.map((blocker) => blocker.code),
    ['label'],
  );
  state.labels = ['agent:batch', 'agent:pr-open'];
  state.unresolved = 1;
  assert.deepEqual(
    read().blockers.map((blocker) => blocker.code),
    ['discussion'],
  );
});

test('standalone readiness checks the protected environment, current CI and exact head without a batch issue', () => {
  const { cmd, state } = readinessFixture();
  state.branch = 'codex/unified-delivery';
  state.body = 'Integration';
  state.labels = [];
  const ready = () => (cmd(['readiness', '88']) as { ready: boolean }).ready;
  assert.equal(ready(), true);
  state.approved = false;
  assert.equal(ready(), false);
  state.approved = true;
  state.ci = false;
  assert.equal(ready(), false);
  state.ci = true;
  state.moved = true;
  assert.equal(ready(), false);
  state.moved = false;
  state.unresolved = 1;
  assert.equal(ready(), false);
  state.unresolved = 0;
  state.green.pop();
  assert.equal(ready(), false);
});
test('incomplete batch identity cannot fall through to standalone admission', () => {
  const { cmd, state } = readinessFixture();
  state.labels = [];
  state.body = 'Integration';
  const ready = () => (cmd(['readiness', '88']) as { ready: boolean }).ready;
  assert.equal(ready(), false);
  state.branch = 'feature';
  state.labels = ['agent:batch'];
  assert.equal(ready(), false);
  state.labels = [];
  state.body = 'Integration\n<!-- cospace-reviewed ' + 'a'.repeat(40) + ' -->';
  assert.equal(ready(), false);
});
test('report totals accumulate across retries and freeze at finish', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const dir = mkdtempSync(join(tmpdir(), 'batch-clock-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = reports(dir);
  const report = store.start([{ issue: 1, pr: 0, head: '', priority: 1, action: 'claim' }]);
  const { id } = report;
  const event = (...args: string[]) => store.command([id, 'event', '1', ...args]);
  t.mock.timers.tick(3);
  store.observeBlocking(report, new Set([1]));
  t.mock.timers.tick(5);
  event('start');
  t.mock.timers.tick(7);
  event('testing');
  t.mock.timers.tick(11);
  event('test-failed');
  store.command([id, 'set', '1', 'working', '-', '-', 'unknown', 'unknown', '1', 'unknown']);
  t.mock.timers.tick(13);
  event('testing');
  t.mock.timers.tick(17);
  event('tested');
  event('submitted', '8');
  t.mock.timers.tick(19);
  event('review');
  assert.throws(() => store.command([id, 'finish']));
  t.mock.timers.tick(23);
  store.command([id, 'set', '1', 'reviewed', '8', 'a'.repeat(40), 'pass', 'pass', '1', 'unknown']);
  const finished = decodeReport(store.command([id, 'finish']));
  assert.deepEqual(finished.items[0]?.timing?.ms, {
    pending: 3,
    blocked: 5,
    implementation: 20,
    testing: 28,
    ci: 19,
    review: 23,
    idle: 0,
  });
  const summary = store.command([id, 'summary']);
  t.mock.timers.tick(100);
  assert.equal(store.command([id, 'summary']), summary);
});

test('development evidence submission binds the PR, head and base without an audit label', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'evidence-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { transport, addIssue, addPull } = queueFixture();
  addIssue(1, 1, ['agent:pr-open', 'risk:normal']);
  const pull = addPull(201, 1, 'agent:pr-open');
  const file = join(dir, 'evidence.json');
  writeFileSync(
    file,
    JSON.stringify({
      acceptance: [{ criterion: 'works', status: 'passed', evidence: 'case passes' }],
      tests: [{ name: 'unit', status: 'passed', command: 'npm test' }],
      uncovered: [],
      risks: ['none'],
    }),
  );
  const cmd = batchClient(
    { run: transport.run, pages: (_bin: string, route: string) => transport.page('gh', route) },
    {
      readEvidence: (_issue, head) => ({
        head,
        base: 'd'.repeat(40),
        patch: 'e'.repeat(64),
        files: ['test/sample.test.ts'],
      }),
    },
  );
  const result = cmd(['evidence', '1', '201', pull.head, file]) as {
    action: string;
    state: string;
    head: string;
    base: string;
  };
  assert.equal(result.action, 'evidence');
  assert.equal(result.state, 'complete');
  assert.equal(result.head, pull.head);
  assert.equal(result.base, '0'.repeat(40));
  assert.match(pull.body, /<!-- cospace-evidence-start -->/u);
  assert.match(pull.body, /"head": "/u);
  assert.ok(pull.labels.includes('agent:pr-open'));
  assert.ok(!pull.labels.includes('agent:review'));
});
