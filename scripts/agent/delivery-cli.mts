import { appendFileSync } from 'node:fs';
import { available, inventory, development } from './delivery-intake.mts';
import { github } from './delivery-github.mts';
import { storage, type Ledger } from './delivery-store.mts';
import { sha, planDelivery, transact, type Observation } from './delivery.mts';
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
  intake?: ReturnType<typeof inventory>,
) {
  const rows = facts.map((o) => planDelivery(o, data.tasks, now));
  const dev = intake ? development(intake, data.tasks, now) : [];
  const tasks = [...rows.flatMap((row) => row.tasks), ...dev];
  const requests = [...data.requests];
  if (command) {
    const { actor, action, task, attempt, evidence, request } = command;
    const key = JSON.stringify([actor, request, action, task, attempt, evidence]);
    if (!requests.includes(key)) {
      if (requests.some((k) => k.startsWith(JSON.stringify([actor, request]).slice(0, -1) + ',')))
        throw Error('Duplicate request');
      const job = tasks.find((t) => t.id === task);
      if (!job) throw Error('Retired task');
      if (
        action === 'claim' &&
        !available(
          job,
          [...tasks, ...data.tasks.filter((t) => t.pr && !facts.some((f) => f.pr === t.pr))],
          intake?.issues ?? [],
          now,
        )
      )
        throw Error('Busy or conflicting task');
      Object.assign(job, transact(job, actor, action, attempt, now, evidence));
      requests.push(key);
    }
  }
  const summary = facts.map((o) => planDelivery(o, tasks, now));
  return {
    summary,
    data: { tasks: [...summary.flatMap((r) => r.tasks), ...dev], requests: requests.slice(-1000) },
  };
}
function main() {
  const [mode, ...args] = process.argv.slice(2);
  if (mode !== 'preview' && mode !== 'apply') throw Error('Use preview or apply');
  const env = process.env;
  const repo = env.GITHUB_REPOSITORY ?? 'hanfang5057-byte/co-space';
  const client = github(repo, 'gh');
  const apply = mode === 'apply';
  if (apply && (env.GITHUB_ACTIONS !== 'true' || args.length))
    throw Error('Trusted workflow required');
  const store = storage(process.cwd());
  const before = apply ? store.load() : undefined;
  const action = env.DELIVERY_ACTION;
  if (before && !before.data.adopted && action !== 'adopt') {
    if (action && action !== 'reconcile') throw Error('Adoption required');
    console.log('Waiting for explicit adoption after promotion');
    return;
  }
  if (action === 'adopt') {
    if (
      !apply ||
      env.GITHUB_REF !== 'refs/heads/dev' ||
      env.GITHUB_EVENT_NAME !== 'workflow_dispatch'
    )
      throw Error('Expected trusted adoption');
    const workflow = 'contents/.github/workflows/agent-delivery.yml?ref=';
    for (const path of [
      workflow,
      'contents/scripts/agent/delivery-cli.mts?ref=',
      'contents/scripts/agent/worker.mts?ref=',
    ]) {
      if (sha(client.api(path + 'main').sha) !== sha(client.api(path + 'dev').sha))
        throw Error('Promote the delivery implementation first');
    }
    if (!before?.data.adopted && before?.data.tasks.some((t) => !t.result && t.until > Date.now()))
      throw Error('Active leases prevent adoption');
  }
  const intake = inventory(client);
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

  const command =
    apply && action && action !== 'reconcile' && action !== 'adopt'
      ? {
          actor: env.GITHUB_ACTOR ?? '',
          action,
          task: env.DELIVERY_TASK ?? '',
          attempt: Number(env.DELIVERY_ATTEMPT),
          evidence: env.DELIVERY_EVIDENCE ?? '',
          request: env.DELIVERY_REQUEST || env.GITHUB_RUN_ID || '',
        }
      : undefined;
  const data = before?.data ?? { tasks: [], requests: [] };
  if (action === 'adopt' && failed.length) throw Error('Incomplete inventory');
  const now = Date.now();
  const result = reconcile(
    facts,
    before && !before.data.adopted ? { tasks: [], requests: [] } : data,
    now,
    command,
    intake,
  );
  const issues = intake.issues.map((i) => ({
    issue: i.number,
    linked: intake.reserved.has(i.number),
    labels: i.labels,
  }));
  if (before) result.data.tasks.push(...before.data.tasks.filter((t) => failed.includes(t.pr)));
  const summary = {
    rows: result.summary,
    issues,
    unavailable: failed,
    available: result.data.tasks
      .filter((t) => !failed.includes(t.pr) && available(t, result.data.tasks, intake.issues, now))
      .map((t) => t.id),
  };
  if (before) {
    store.save(before, { ...result.data, adopted: true }, summary);
    if (
      env.GITHUB_OUTPUT &&
      result.summary.some((r) => ['eligible', 'awaiting_decision'].includes(r.phase))
    )
      appendFileSync(env.GITHUB_OUTPUT, 'adopted=true\n');
  }
  console.log(JSON.stringify({ ...summary, tasks: result.data.tasks }, null, 2));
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
