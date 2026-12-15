import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { numberId, record, string } from './github.mts';
import { repairState } from './queue.mts';

function valid(ok: boolean): asserts ok {
  if (!ok) throw new Error('Invalid batch report or transition');
}
function choice(input: unknown, values: string[]) {
  const value = string(input);
  valid(values.includes(value));
  return value;
}
function timestamp(value: unknown) {
  const iso = string(value);
  valid(new Date(iso).toISOString() === iso);
  return iso;
}
function sha(value: unknown) {
  if (value === null) return null;
  const head = string(value);
  valid(/^[a-f0-9]{40}$/u.test(head));
  return head;
}
function task(value: unknown) {
  const row = record(value);
  const issue = numberId(row.issue);
  const pr = row.pr === 0 ? 0 : numberId(row.pr);
  const head = row.head === '' ? '' : sha(row.head);
  const priority = numberId(row.priority);
  const action = choice(row.action, ['claim', 'resume', 'repair', 'review']);
  valid(
    priority <= 3 &&
      Boolean(pr) === Boolean(head) &&
      Boolean(pr) === ['repair', 'review'].includes(action),
  );
  const digest = row.digest === undefined ? undefined : string(row.digest);
  valid(digest === undefined || /^[a-f0-9]{64}$/u.test(digest));
  return { issue, pr, head, priority, action, ...(digest ? { digest } : {}) };
}
const outcomes = ['unknown', 'pass', 'fail'];
const delivered = ['ready', 'merged', 'published'];
function item(value: unknown) {
  const row = record(value);
  const issue = numberId(row.issue);
  const pr = row.pr === null ? null : numberId(row.pr);
  const state = choice(row.state, [
    'planned',
    'working',
    'waiting',
    'failed',
    'deferred',
    'queued',
    ...delivered,
  ]);
  const tests = choice(row.tests, outcomes);
  const ci = choice(row.ci, [...outcomes, 'waiting']);
  const firstCI = choice(row.firstCI, outcomes);
  const repairs = row.repairs;
  valid(typeof repairs === 'number' && Number.isInteger(repairs) && repairs >= 0 && repairs <= 2);
  const reason = choice(row.reason, [
    'unknown',
    'limit',
    'access',
    'dependency',
    'conflict',
    'tests',
    'ci',
    'review',
    'other',
  ]);
  const reviewedHead = sha(row.reviewedHead);
  valid(!reviewedHead || Boolean(pr));
  if (delivered.includes(state) || state === 'queued')
    valid(Boolean(reviewedHead) && tests === 'pass' && ci === 'pass');
  if (state === 'waiting') valid(Boolean(pr) && ci === 'waiting');
  if (reason === 'limit')
    valid(state === 'deferred' && repairState('changes', repairs) === 'agent:deferred');
  return { issue, pr, state, reviewedHead, tests, ci, firstCI, repairs, reason };
}
function identifier(value: unknown) {
  const id = string(value);
  valid(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/u.test(id));
  return id;
}
/** Decode a complete v1 snapshot. Only allowlisted fields reach disk or output. */
export function decodeReport(value: unknown) {
  const row = record(value);
  valid(row.version === 1 && Array.isArray(row.plan) && Array.isArray(row.items));
  const plan = row.plan.map(task);
  const items = row.items.map(item);
  valid(
    plan.length <= 50 &&
      new Set(plan.map((t) => t.issue)).size === plan.length &&
      plan.length === items.length,
  );
  const id = identifier(row.id);
  const startedAt = timestamp(row.startedAt);
  const endedAt = row.endedAt === null ? null : timestamp(row.endedAt);
  valid(!endedAt || endedAt >= startedAt);
  for (const [index, entry] of items.entries()) {
    const planned = plan[index];
    valid(planned?.issue === entry.issue && (!planned.pr || planned.pr === entry.pr));
    if (endedAt) valid(!['planned', 'working'].includes(entry.state));
  }
  return { version: 1, id, startedAt, endedAt, plan, items };
}
type Report = ReturnType<typeof decodeReport>;
function summary(report: Report) {
  return [
    report.id +
      ' ' +
      report.startedAt +
      ' – ' +
      (report.endedAt ?? 'in progress') +
      ' (' +
      report.items.length +
      ')',
    ...report.items.map(
      (i) =>
        '#' +
        i.issue +
        ' PR ' +
        (i.pr ?? 'unknown') +
        ' ' +
        i.state +
        ' reviewed ' +
        (i.reviewedHead ?? 'unknown') +
        ' tests ' +
        i.tests +
        ' CI ' +
        i.ci +
        ' first CI ' +
        i.firstCI +
        ' repairs ' +
        i.repairs +
        ' reason ' +
        i.reason,
    ),
  ].join('\n');
}

/** Persist one fixed plan and replace individual observations with absolute counts. */
export function reports(dir = join(homedir(), '.cospace', 'batch-reports')) {
  const file = (id: string) => join(dir, identifier(id) + '.json');
  function save(input: unknown) {
    const report = decodeReport(input);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = join(dir, randomUUID() + '.tmp');
    writeFileSync(tmp, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    renameSync(tmp, file(report.id));
    return report;
  }
  function start(snapshot: unknown) {
    valid(Array.isArray(snapshot));
    const plan = snapshot.map(task);
    const startedAt = new Date().toISOString();
    return save({
      version: 1,
      id: randomUUID(),
      startedAt,
      endedAt: plan.length ? null : startedAt,
      plan,
      items: plan.map((t) => ({
        issue: t.issue,
        pr: t.pr || null,
        state: 'planned',
        reviewedHead: null,
        tests: 'unknown',
        ci: 'unknown',
        firstCI: 'unknown',
        repairs: 0,
        reason: 'unknown',
      })),
    });
  }
  function command(args: string[]) {
    const [key, action = 'json', ...fields] = args;
    const id = identifier(key);
    const report = decodeReport(JSON.parse(readFileSync(file(id), 'utf8')));
    valid(report.id === id);
    if (action === 'set') {
      valid(fields.length === 8);
      const [issue, state, pr, head, tests, ci, count, reason] = fields;
      const old = report.items.find((i) => i.issue === Number(issue));
      valid(old !== undefined && Number(count) >= old.repairs);
      const firstCI =
        old.firstCI === 'unknown' && (ci === 'pass' || ci === 'fail') ? ci : old.firstCI;
      const next = item({
        issue: old.issue,
        state,
        pr: pr === '-' ? null : Number(pr),
        reviewedHead: head === '-' ? null : head,
        tests,
        ci,
        firstCI,
        repairs: Number(count),
        reason,
      });
      valid(!old.pr || old.pr === next.pr);
      if (report.endedAt)
        valid(
          delivered.includes(old.state) &&
            delivered.indexOf(next.state) >= delivered.indexOf(old.state) &&
            next.reviewedHead === old.reviewedHead &&
            next.repairs === old.repairs,
        );
      Object.assign(old, next);
      return save(report);
    }
    valid(!fields.length);
    if (action === 'finish') {
      report.endedAt ??= new Date().toISOString();
      return save(report);
    }
    if (action === 'summary') return summary(report);
    valid(action === 'json');
    return report;
  }
  return { start, command };
}
