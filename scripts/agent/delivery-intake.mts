import { createHash } from 'node:crypto';
import { item } from './batch.mts';
import { record, string, numberId } from './github.mts';
import { dependencies, plan, type Item } from './queue.mts';
import { parseClosingIssueNumbers } from './release-issues.mts';
import { conflict, parse } from './parallel.mts';
import type { Task } from './delivery.mts';
import type { github } from './delivery-github.mts';

/** Inventory all open issues. Reserve even ambiguous PR links to prevent duplicate work. */
export function inventory(client: Pick<ReturnType<typeof github>, 'list' | 'api'>) {
  const issues = client
    .list('issues?state=open&per_page=100')
    .filter((r) => !r.pull_request)
    .map(item);
  const pulls = client.list('pulls?state=open&per_page=100');
  const reserved = new Set<number>();
  for (const p of pulls) {
    const branch = /^codex\/issue-(\d+)$/u.exec(string(record(p.head).ref));
    if (branch) reserved.add(numberId(Number(branch[1])));
    for (const n of parseClosingIssueNumbers(string(p.body ?? ''))) reserved.add(n);
  }
  const completed = new Set(
    issues.filter((i) => i.labels.includes('release:pending')).map((i) => i.number),
  );
  const open = new Set(issues.map((i) => i.number));
  for (const n of new Set(issues.flatMap((i) => dependencies(i.body)))) {
    if (!n || open.has(n)) continue;
    const dep = client.api('issues/' + n);
    if (!dep.pull_request && dep.state === 'closed' && dep.state_reason === 'completed')
      completed.add(n);
  }
  return { issues, completed, reserved };
}

/** Create development leases only for unassigned, planned issues without a PR. */
export function development(
  { issues, completed, reserved }: ReturnType<typeof inventory>,
  previous: Task[],
  now: number,
) {
  const candidates = issues.filter(
    (i) =>
      !i.labels.includes('agent:deferred') &&
      !reserved.has(i.number) &&
      i.labels.some((l) => ['risk:low', 'risk:normal', 'risk:high'].includes(l)) &&
      (i.labels.includes('agent:ready') || i.labels.includes('agent:in-progress')),
  );
  const result: Task[] = [];
  for (const i of candidates) {
    const id = createHash('sha256')
      .update(
        JSON.stringify([
          'develop',
          i.number,
          i.body,
          i.labels.filter((l) => !l.startsWith('agent:')).sort(),
        ]),
      )
      .digest('hex');
    const old = previous.find((t) => t.kind === 'develop' && t.id === id);
    if (
      !plan([i], [], completed, now, 1).length &&
      !(
        old &&
        i.labels.includes('agent:in-progress') &&
        plan(
          [
            {
              ...i,
              labels: i.labels.filter((l) => l !== 'agent:in-progress').concat('agent:ready'),
            },
          ],
          [],
          completed,
          now,
          1,
        ).length
      )
    )
      continue;
    result.push(
      old ?? {
        kind: 'develop',
        issue: i.number,
        pr: 0,
        id,
        head: id.slice(0, 40),
        owner: '',
        attempt: 0,
        until: 0,
        heartbeat: 0,
        failures: 0,
        result: '',
        evidence: '',
        feedback: '',
      },
    );
  }
  const priority = (t: Task) =>
    Number(
      /(?:^|\n)Priority: p([123])\b/iu.exec(
        issues.find((i) => i.number === t.issue)?.body ?? '',
      )?.[1] ?? 3,
    );
  return result.sort((a, b) => priority(a) - priority(b) || Number(a.issue) - Number(b.issue));
}

/** Check reservations again inside the serialized state writer. */
export function available(task: Task, tasks: Task[], issues: Item[], now: number) {
  if (task.result || task.until > now) return false;
  const writes = (t: Task) => ['develop', 'repair', 'sync'].includes(t.kind);
  const scope = (t: Task) => parse(issues.find((i) => i.number === t.issue)?.body ?? '') ?? null;
  return !tasks.some(
    (t) =>
      t.until > now &&
      !t.result &&
      ((t.pr === task.pr && task.pr !== 0) ||
        (writes(task) && writes(t) && Boolean(conflict(scope(task), scope(t))))),
  );
}
