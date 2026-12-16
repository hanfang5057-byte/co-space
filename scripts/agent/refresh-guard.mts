import { numberId, record, run, string } from './github.mts';
import { sha } from './delivery.mts';
import { decode } from './delivery-store.mts';

/** Rerun only a superseded first failure on the matching PR revision. */
export function refreshable(runs: unknown, pr: number, head: string, base: string) {
  if (!Array.isArray(runs)) throw Error('Missing guard runs');
  const latest = runs
    .map(record)
    .filter(
      (r) =>
        r.head_sha === head &&
        r.event === 'pull_request' &&
        Array.isArray(r.pull_requests) &&
        r.pull_requests.some((value: unknown) => {
          const link = record(value);
          return (
            link.number === pr && record(link.base).sha === base && record(link.head).sha === head
          );
        }),
    )
    .sort((a, b) => numberId(b.id) - numberId(a.id))[0];
  if (latest?.conclusion === 'failure' && latest.run_attempt === 1) return numberId(latest.id);
}
if (import.meta.main) {
  const repo = string(process.env.GITHUB_REPOSITORY);
  const path = 'repos/' + repo + '/';
  const api = (route: string) => record(JSON.parse(run('gh', ['api', path + route])));
  const state = record(
    JSON.parse(
      run('gh', [
        'api',
        path + 'contents/delivery.json?ref=cospace-delivery-state',
        '-H',
        'Accept: application/vnd.github.raw+json',
      ]),
    ),
  );
  const rows = record(state.summary).rows;
  if (!decode(state).adopted || !Array.isArray(rows)) throw Error('Expected adopted state');
  for (const row of rows.map(record)) {
    if (!['eligible', 'awaiting_decision'].includes(string(row.phase))) continue;
    const o = record(row.observation);
    const head = sha(o.head);
    const pr = numberId(row.pr);
    const base = sha(o.base);
    const current = api('pulls/' + pr);
    if (
      current.state !== 'open' ||
      record(current.head).sha !== head ||
      record(current.base).sha !== base
    )
      continue;
    const runs = api(
      'actions/workflows/agent-pr-guard.yml/runs?event=pull_request&head_sha=' +
        head +
        '&per_page=100',
    );
    const id = refreshable(runs.workflow_runs, pr, head, base);
    if (id) run('gh', ['api', '-X', 'POST', path + 'actions/runs/' + id + '/rerun']);
  }
}
