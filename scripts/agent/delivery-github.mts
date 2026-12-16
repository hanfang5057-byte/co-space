import { decode } from './delivery-store.mts';
import { names, numberId, record, run, string } from './github.mts';
import { isProtectedPath, reviewedHead } from './pr-rules.mts';
import { dependencies, APPROVAL_CHECK } from './queue.mts';
import { parseClosingIssueNumbers } from './release-issues.mts';
import { planDelivery, classifyJobs, sha, type Observation } from './delivery.mts';

/** The PR or its target changed between the two GitHub reads. */
export class SnapshotChanged extends Error {}

/** Retry one full observation after concurrent metadata changes. */
export function observeStable(read: () => Observation): Observation {
  try {
    return read();
  } catch (error) {
    if (!(error instanceof SnapshotChanged)) throw error;
    return read();
  }
}

function rows(input: unknown) {
  if (!Array.isArray(input)) throw Error('Incomplete API list');
  return input.map(record);
}
/** Read-only GitHub adapter. Never executes code from an observed branch. */
export function github(repo: string, binary: string, execute = run) {
  if (!/^[\w.-]+\/[\w.-]+$/u.test(repo)) throw Error('Invalid repository');
  function api(path: string) {
    return record(JSON.parse(execute(binary, ['api', 'repos/' + repo + '/' + path])));
  }
  function list(path: string) {
    const pages: unknown = JSON.parse(
      execute(binary, ['api', '--paginate', '--slurp', 'repos/' + repo + '/' + path]),
    );
    if (!Array.isArray(pages)) throw Error('Invalid pages');
    return pages.flatMap(rows);
  }
  function pulls() {
    return list('pulls?base=dev&state=open&per_page=100')
      .filter(
        (p) =>
          Boolean(record(p.head).repo) &&
          record(record(p.head).repo).full_name === repo &&
          string(record(p.head).ref).startsWith('codex/issue-'),
      )
      .map((p) => numberId(p.number));
  }
  function observe(pr: number): Observation {
    return observeStable(() => readSnapshot(pr));
  }
  function readSnapshot(pr: number): Observation {
    const path = 'pulls/' + numberId(pr);
    const p = api(path);
    const base = sha(api('commits/dev').sha);
    const head = sha(record(p.head).sha);
    const body = string(p.body ?? '');
    const links = parseClosingIssueNumbers(body);
    const issue = numberId(links[0]);
    if (
      links.length !== 1 ||
      record(p.head).ref !== 'codex/issue-' + issue ||
      record(p.base).ref !== 'dev' ||
      record(record(p.head).repo).full_name !== repo ||
      p.state !== 'open'
    )
      throw Error('Unmanaged PR');
    const linked = api('issues/' + issue);
    const labels = [...names(p.labels), ...names(linked.labels)];
    const unmet = dependencies(string(linked.body ?? '')).filter((n) => {
      if (!n) return true;
      const events = list('issues/' + n + '/timeline?per_page=100');
      return !events.some((e) => {
        if (e.event !== 'cross-referenced' || !e.source) return false;
        const source = record(record(e.source).issue);
        if (
          !source.pull_request ||
          source.repository_url !== 'https://api.github.com/repos/' + repo
        )
          return false;
        const merged = api('pulls/' + numberId(source.number));
        return (
          merged.merged === true &&
          record(merged.base).ref === 'dev' &&
          parseClosingIssueNumbers(string(merged.body ?? '')).includes(n)
        );
      });
    });
    const { ci, approved, risk, runId, runAttempt } = checksFor(
      pr,
      head,
      base,
      labels,
      p.changed_files,
      false,
    );
    const after = api(path);
    if (
      record(after.head).sha !== head ||
      sha(api('commits/dev').sha) !== base ||
      after.state !== 'open' ||
      after.body !== p.body ||
      after.draft !== p.draft ||
      names(after.labels).join() !== names(p.labels).join()
    )
      throw new SnapshotChanged('PR changed during observation');
    return {
      pr,
      base,
      head,
      issue,
      verification: labels.includes('agent:verify'),
      risk,
      dependencies: unmet,
      run: runId,
      runAttempt,
      ci,
      approved,
      candidate:
        after.mergeable === true && after.merge_commit_sha ? sha(after.merge_commit_sha) : '',
      hold:
        linked.state !== 'open' ||
        after.auto_merge != null ||
        after.draft !== false ||
        labels.some((l) =>
          [
            'do-not-merge',
            'needs-human',
            'agent:blocked',
            'agent:deferred',
            'release:pending',
          ].includes(l),
        ),
      behind: after.mergeable_state === 'behind' || record(after.base).sha !== base,
      conflict:
        labels.includes('agent:changes-requested') ||
        labels.includes('agent:conflict') ||
        after.mergeable === false ||
        after.mergeable_state === 'dirty',
      reviewed:
        reviewedHead(body, head) &&
        body.includes('**reviewedBase**\n' + base) &&
        !labels.includes('agent:changes-requested'),
    };
  }
  /** Verify CI and environment decisions against the same PR and revision. */
  function checksFor(
    pr: number,
    head: string,
    base: string,
    labels: string[],
    changedFiles: unknown,
    standalone: boolean,
  ) {
    const path = 'pulls/' + pr;
    const files = list(path + '/files?per_page=100');
    if (files.length !== changedFiles) throw Error('Incomplete paths');
    const protectedPath = files.some(
      (f) =>
        isProtectedPath(string(f.filename)) ||
        Boolean(f.previous_filename && isProtectedPath(string(f.previous_filename))),
    );
    const risk = protectedPath
      ? 'protected'
      : labels.includes('risk:high')
        ? 'high'
        : labels.includes('risk:normal')
          ? 'normal'
          : labels.includes('risk:low')
            ? 'low'
            : standalone
              ? 'normal'
              : 'unknown';
    const runs = rows(
      api('actions/workflows/ci.yml/runs?event=pull_request&head_sha=' + head + '&per_page=100')
        .workflow_runs,
    );
    const latest = runs
      .filter(
        (r) =>
          r.head_sha === head &&
          r.event === 'pull_request' &&
          rows(r.pull_requests).some(
            (link) =>
              link.number === pr &&
              record(link.base).sha === base &&
              record(link.head).sha === head,
          ),
      )
      .sort((a, b) => numberId(b.id) - numberId(a.id))[0];
    const runId = latest ? numberId(latest.id) : 0;
    let ci: Observation['ci'] = 'missing';
    if (latest) {
      const jobs = api(
        'actions/runs/' +
          runId +
          '/attempts/' +
          numberId(latest.run_attempt) +
          '/jobs?per_page=100',
      );
      const checks = rows(jobs.jobs);
      if (checks.length !== jobs.total_count) throw Error('Incomplete jobs');
      ci = latest.status === 'completed' ? classifyJobs(checks) : 'pending';
      if (latest.status === 'completed' && ci === 'pending') ci = 'infrastructure';
    }
    const checks = api('commits/' + head + '/check-runs?filter=latest&per_page=100');
    const approvalRuns = rows(
      api(
        'actions/workflows/agent-approval.yml/runs?event=pull_request&head_sha=' +
          head +
          '&per_page=100',
      ).workflow_runs,
    );
    const gate = approvalRuns
      .filter(
        (r) => r.head_sha === head && rows(r.pull_requests).some((link) => link.number === pr),
      )
      .sort((a, b) => numberId(b.id) - numberId(a.id))[0];
    // Label and body edits cancel and restart the approval workflow, so one
    // head can expose several approval check runs. Keep only the check run
    // that belongs to the latest gate run's check suite.
    const gateSuite = gate ? numberId(gate.check_suite_id) : 0;
    const approvals = rows(checks.check_runs)
      .filter(
        (c) =>
          c.name === APPROVAL_CHECK &&
          c.head_sha === head &&
          record(c.app).slug === 'github-actions' &&
          gateSuite !== 0 &&
          numberId(record(c.check_suite).id) === gateSuite,
      )
      .sort((a, b) => numberId(b.id) - numberId(a.id));
    const approval = approvals[0];
    let human = true;
    if ((risk === 'protected' || risk === 'high') && gate?.conclusion === 'success') {
      const decisions = list('actions/runs/' + numberId(gate.id) + '/approvals').filter((d) =>
        rows(d.environments).some((e) => e.name === 'agent-human-approval'),
      );
      human =
        decisions.length === 1 &&
        decisions[0]?.state === 'approved' &&
        record(decisions[0].user).id === 230938498;
    }
    const approved =
      human &&
      approval?.conclusion === 'success' &&
      risk !== 'unknown' &&
      gate?.conclusion === 'success' &&
      rows(gate.pull_requests).some((link) => link.number === pr && record(link.base).sha === base);

    return { ci, approved, risk, runId, runAttempt: latest ? numberId(latest.run_attempt) : 0 };
  }
  function standaloneAdmission(
    pr: number,
    head: string,
    base: string,
    labels: string[],
    changedFiles: unknown,
  ) {
    const evidence = checksFor(pr, sha(head), sha(base), labels, changedFiles, true);
    return evidence.ci === 'passed' && evidence.approved;
  }
  function admission(pr: number, head: string, requireApproval: boolean) {
    const observed = observe(pr);
    if (observed.head !== head) return false;
    const data = decode(
      JSON.parse(
        execute(binary, [
          'api',
          'repos/' + repo + '/contents/delivery.json?ref=cospace-delivery-state',
          '-H',
          'Accept: application/vnd.github.raw+json',
        ]),
      ),
    );
    const decision = planDelivery(observed, data.tasks, Date.now());
    const verified = decision.tasks.some((t) => t.kind === 'verify' && t.result === 'complete');
    return (
      data.adopted === true &&
      admitted(
        { ...observed, verification: Boolean(observed.verification && !verified) },
        head,
        requireApproval,
      ) &&
      !data.tasks.some(
        (t) => t.pr === pr && t.head === head && ['defect', 'blocked'].includes(t.result),
      )
    );
  }
  return { pulls, observe, admission, standaloneAdmission, list, api };
}

/** Independent PR admission. The separate protected environment still decides approval. */
export function admitted(o: Observation, head: string, requireApproval: boolean) {
  return (
    o.head === head &&
    !o.verification &&
    !o.hold &&
    !o.behind &&
    !o.conflict &&
    o.dependencies.length === 0 &&
    o.candidate !== '' &&
    o.reviewed &&
    o.ci === 'passed' &&
    o.risk !== 'unknown' &&
    (!requireApproval || o.approved)
  );
}
