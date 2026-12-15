import { appendFileSync } from 'node:fs';
import { github } from './delivery-github.mts';
import { storage, type Ledger } from './delivery-store.mts';
import { planDelivery, transact, type Observation } from './delivery.mts';
import { numberId } from './github.mts';

/** Apply one authenticated workflow command against freshly observed revisions. */
export function reconcile(
  facts: Observation[],
  data: Ledger,
  now: number,
  command?: {
    actor: string;
    action: string;
    task: string;
    attempt: number;
    evidence: string;
    request: string;
  },
) {
  const rows = facts.map((o) => planDelivery(o, data.tasks, now));
  const tasks = rows.flatMap((row) => row.tasks);
  const requests = [...data.requests];
  if (command) {
    const { actor, action, task, attempt, evidence, request } = command;
    const key = JSON.stringify([actor, request, action, task, attempt, evidence]);
    if (!requests.includes(key)) {
      if (requests.some((k) => k.startsWith(JSON.stringify([actor, request]).slice(0, -1) + ',')))
        throw Error('Duplicate request');
      const job = tasks.find((t) => t.id === task);
      if (!job) throw Error('Retired task');
      Object.assign(job, transact(job, actor, action, attempt, now, evidence));
      requests.push(key);
    }
  }
  const summary = facts.map((o) => planDelivery(o, tasks, now));
  return {
    summary,
    data: { tasks: summary.flatMap((r) => r.tasks), requests: requests.slice(-1000) },
  };
}
function main() {
  const [mode, ...args] = process.argv.slice(2);
  if (mode !== 'preview' && mode !== 'apply') throw Error('Use preview or apply');
  const env = process.env;
  const repo = env.GITHUB_REPOSITORY ?? 'hanfang5057-byte/co-space';
  const client = github(repo, env.GITHUB_ACTIONS === 'true' ? 'gh' : 'issue-gh');
  const apply = mode === 'apply';
  if (apply && (env.GITHUB_ACTIONS !== 'true' || env.COSPACE_DELIVERY !== 'native' || args.length))
    throw Error('Native workflow required');
  const store = storage(process.cwd());
  const before = apply ? store.load() : undefined;
  const ids = args.length ? args.map((n) => numberId(Number(n))) : client.pulls();
  const facts: Observation[] = [];
  const failed: number[] = [];
  for (const n of ids) {
    try {
      facts.push(client.observe(n));
    } catch {
      failed.push(n);
    }
  }
  const action = env.DELIVERY_ACTION;
  const command =
    apply && action && action !== 'reconcile'
      ? {
          actor: env.GITHUB_ACTOR ?? '',
          action,
          task: env.DELIVERY_TASK ?? '',
          attempt: Number(env.DELIVERY_ATTEMPT),
          evidence: env.DELIVERY_EVIDENCE ?? '',
          request: env.GITHUB_RUN_ID ?? '',
        }
      : undefined;
  const data = before?.data ?? { tasks: [], requests: [] };
  const result = reconcile(facts, data, Date.now(), command);
  if (before) {
    result.data.tasks.push(...before.data.tasks.filter((t) => failed.includes(t.pr)));
    store.save(before, result.data, { rows: result.summary, unavailable: failed });
  }
  console.log(JSON.stringify({ failed, rows: result.summary }, null, 2));
  if (env.GITHUB_STEP_SUMMARY) {
    const lines = result.summary.map(
      (r) =>
        '[#' +
        r.pr +
        '](https://github.com/' +
        repo +
        '/pull/' +
        r.pr +
        ') · ' +
        r.phase +
        ' · ' +
        r.reason +
        ' · ' +
        r.actor +
        ' · ' +
        r.observation.risk +
        (r.observation.run
          ? ' · [CI](https://github.com/' + repo + '/actions/runs/' + r.observation.run + ')'
          : ''),
    );
    appendFileSync(env.GITHUB_STEP_SUMMARY, lines.join('\n\n') + '\n');
  }
  if (failed.length) process.exitCode = 1;
}
if (import.meta.main) main();
