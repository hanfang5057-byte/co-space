import { observe } from './adapter.mts';
import { checks, empty, reconcile, simulate, status, work, type State } from './kernel.mts';
export function fixture(number: number) {
  return {
    number,
    head: number.toString(16).padStart(40, '0'),
    base: 'a'.repeat(40),
    policy: 'v1',
    open: true,
    draft: false,
    landed: false,
    risk: number === 251 ? 'protected' : 'low',
    dependencies: number === 253 ? [251] : [],
  };
}
export function verify(s: State, number: number, now: number) {
  for (const kind of ['ci', 'audit', 'candidate']) {
    const job = work(s, kind, now, { number, kind });
    if (!job || !('sha' in job)) continue;
    work(
      s,
      kind,
      now,
      {
        ...job,
        answer: {
          result: 'pass',
          sha: job.sha,
          urls: ['https://example.org/audit'],
          resolved: [],
          checks: checks.map((name) => ({
            name,
            sha: job.sha,
            result: 'SUCCESS',
            url: 'https://example.org/check',
          })),
        },
      },
      job.id,
    );
  }
}
export async function run() {
  const s = empty();
  const trace = [];
  const requests: string[] = [];
  for (const n of [251, 252, 253, 254]) {
    const f = fixture(n);
    const current = await observe('fixture/repo', n, f, async (url, init) => {
      requests.push(init?.method ?? 'GET');
      if (init?.method !== 'GET') throw Error('unexpected write');
      return Response.json(
        String(url).endsWith('/commits/dev')
          ? { sha: f.base }
          : {
              number: n,
              head: { sha: f.head },
              base: { ref: 'dev' },
              merged: false,
              state: 'open',
              draft: false,
            },
      );
    });
    reconcile(s, current, 1);
    if (n !== 254) verify(s, n, 2);
    trace.push(status(s.prs[n]!, 2));
  }
  const waiting = status(s.prs[251]!, 2).state;
  const dependent = status(s.prs[253]!, 2).state;
  const idle = status(s.prs[254]!, 2).reason_code;
  const independent = simulate(s, 252, s.prs[252]!.candidate!.id, 3, true).state;
  return {
    reads: requests.length,
    waiting,
    independent,
    dependent,
    idle,
    writes: requests.filter((method) => method !== 'GET').length,
    trace,
    metrics: Object.values(s.prs).map((p) => ({
      pr: p.number,
      waitMs: p.merged && p.accepted ? p.merged - p.accepted : null,
      actions: p.decisions.length,
      falseRepairs: p.tasks.filter((t) => t.kind === 'repair' && !p.findings.length).length,
    })),
  };
}
if (import.meta.main) console.log(JSON.stringify(await run(), null, 2));
