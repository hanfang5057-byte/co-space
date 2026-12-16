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
const phases = ['pending', 'blocked', 'implementation', 'testing', 'ci', 'review', 'idle'];
function timing(input: unknown) {
  const row = record(input);
  const totals = record(row.ms);
  const ms: Record<string, number> = {};
  for (const key of phases) {
    const value = totals[key] ?? 0;
    valid(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0);
    ms[key] = value;
  }
  return { phase: choice(row.phase, phases), since: timestamp(row.since), ms };
}
function transition(previous: ReturnType<typeof timing> | undefined, phase: string, now: string) {
  if (!previous) return timing({ phase, since: now, ms: {} });
  const elapsed = Math.max(0, Date.parse(now) - Date.parse(previous.since));
  const key = previous.phase;
  return timing({
    phase,
    since: now,
    ms: { ...previous.ms, [key]: (previous.ms[key] ?? 0) + elapsed },
  });
}
function item(value: unknown) {
  const row = record(value);
  const issue = numberId(row.issue);
  const pr = row.pr === null ? null : numberId(row.pr);
  const state = choice(row.state, [
    'planned',
    'working',
    'waiting',
    'reviewing',
    'failed',
    'deferred',
    'reviewed',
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
  if (delivered.includes(state) || state === 'reviewed')
    valid(Boolean(reviewedHead) && tests === 'pass' && ci === 'pass');
  if (state === 'reviewing') valid(Boolean(pr) && ci === 'pass');
  if (state === 'waiting') valid(Boolean(pr) && ci === 'waiting');
  if (reason === 'limit')
    valid(state === 'deferred' && repairState('changes', repairs) === 'agent:deferred');
  return {
    issue,
    pr,
    state,
    reviewedHead,
    submittedHead: sha(row.submittedHead ?? null),
    tests,
    ci,
    firstCI,
    repairs,
    reason,
    timing: row.timing === undefined ? undefined : timing(row.timing),
  };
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
    if (endedAt) valid(!['planned', 'working', 'reviewing'].includes(entry.state));
  }
  valid(row.serial === undefined || typeof row.serial === 'boolean');
  const serial = row.serial === true || plan.some((t) => !t.digest);
  return { version: 1, id, startedAt, endedAt, plan, items, serial };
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
        i.reason +
        (i.timing
          ? ' ms ' +
            JSON.stringify(
              transition(i.timing, 'idle', report.endedAt ?? new Date().toISOString()).ms,
            )
          : ''),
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
        timing: timing({ phase: 'pending', since: startedAt, ms: {} }),
        reviewedHead: null,
        tests: 'unknown',
        ci: 'unknown',
        firstCI: 'unknown',
        repairs: 0,
        reason: 'unknown',
      })),
    });
  }
  /** Recover only unfinished work. Pin missing reservations once, without expanding capacity. */
  function recover(id: string, digestFor: (issue: number) => string) {
    const report = command([id]);
    valid(typeof report !== 'string');
    if (report.endedAt) {
      valid(report.items.some((row) => row.state === 'waiting'));
      report.endedAt = null;
      const now = new Date().toISOString();
      for (const row of report.items) {
        if (row.timing)
          row.timing = {
            ...row.timing,
            since: now,
            phase: row.state === 'waiting' ? 'ci' : 'idle',
          };
      }
    }
    for (const [index, task] of report.plan.entries()) {
      const row = report.items[index];
      if (
        row &&
        !task.digest &&
        ['planned', 'working', 'failed', 'waiting', 'reviewing'].includes(row.state)
      )
        task.digest = digestFor(task.issue);
    }
    return save(report);
  }
  /** Persist all changed wait phases in one coordinator write. */
  function observeBlocking(report: Report, blocked: Set<number>) {
    valid(!report.endedAt);
    const now = new Date().toISOString();
    let changed = false;
    const items = report.items.map((row) => {
      const phase = blocked.has(row.issue) ? 'blocked' : 'pending';
      if (row.state !== 'planned' || row.timing?.phase === phase) return row;
      changed = true;
      return { ...row, timing: transition(row.timing, phase, now) };
    });
    if (changed) save({ ...report, items });
  }
  function command(args: string[], submittedHead?: string): Report | string {
    const [key, action = 'json', ...fields] = args;
    const id = identifier(key);
    const report = decodeReport(JSON.parse(readFileSync(file(id), 'utf8')));
    valid(report.id === id);
    if (action === 'event') {
      const [issue, event, pr, revision] = fields;
      const old = report.items.find((i) => i.issue === Number(issue));
      valid(
        old !== undefined &&
          !report.endedAt &&
          fields.length === (event === 'submitted' ? (revision ? 4 : 3) : 2),
      );
      const saveState = (state: string, tests = old.tests, ci = old.ci, reason = 'unknown') =>
        command(
          [
            id,
            'set',
            String(old.issue),
            state,
            String(pr ?? old.pr ?? '-'),
            '-',
            tests,
            ci,
            String(old.repairs),
            reason,
          ],
          revision,
        );
      if (event === 'start' && old.state === 'planned') return saveState('working');
      if (event === 'submitted' && (old.state === 'working' || (old.state === 'planned' && old.pr)))
        return saveState('waiting', old.tests, 'waiting');
      if (event === 'submitted' && old.state === 'waiting' && revision)
        return saveState('waiting', old.tests, 'waiting');
      if (event === 'review' && old.state === 'waiting')
        return saveState('reviewing', old.tests, 'pass');
      if (event === 'tested' && old.state === 'working') return saveState('working', 'pass');
      if (event === 'test-failed' && old.state === 'working')
        return saveState('failed', 'fail', old.ci, 'tests');
      valid(old.state === 'working' && event === 'testing');
      old.timing = transition(old.timing, event, new Date().toISOString());
      return save(report);
    }
    if (action === 'set') {
      valid(fields.length === 8);
      const [issue, state, pr, head, tests, ci, count, reason] = fields;
      const old = report.items.find((i) => i.issue === Number(issue));
      valid(old !== undefined && Number(count) >= old.repairs);
      const firstCI =
        old.firstCI === 'unknown' && (ci === 'pass' || ci === 'fail') ? ci : old.firstCI;
      const next = item({
        issue: old.issue,
        state: state === 'working' && ci === 'waiting' ? 'waiting' : state,
        pr: pr === '-' ? null : Number(pr),
        submittedHead: submittedHead ?? old.submittedHead,
        reviewedHead: head === '-' ? null : head,
        tests,
        ci,
        firstCI,
        repairs: Number(count),
        reason,
      });
      valid(!old.pr || old.pr === next.pr);
      if (report.serial && next.state === 'working' && old.state !== 'working')
        valid(!report.items.some((row) => row.state === 'working'));
      if (report.endedAt)
        valid(
          delivered.includes(old.state) &&
            delivered.indexOf(next.state) >= delivered.indexOf(old.state) &&
            next.reviewedHead === old.reviewedHead &&
            next.repairs === old.repairs,
        );
      const phase =
        next.state === 'waiting'
          ? 'ci'
          : next.state === 'reviewing'
            ? 'review'
            : next.state === 'working'
              ? tests === 'pass'
                ? 'idle'
                : 'implementation'
              : 'idle';
      next.timing = report.endedAt
        ? old.timing
        : transition(old.timing, phase, new Date().toISOString());
      Object.assign(old, next);
      return save(report);
    }
    valid(!fields.length);
    if (action === 'finish') {
      if (!report.endedAt) {
        report.endedAt = new Date().toISOString();
        for (const row of report.items)
          if (row.timing) row.timing = transition(row.timing, 'idle', report.endedAt);
      }
      return save(report);
    }
    if (action === 'summary') return summary(report);
    valid(action === 'json');
    return report;
  }
  return { start, command, observeBlocking, recover };
}
