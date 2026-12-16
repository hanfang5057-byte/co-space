import { decode } from './delivery-store.mts';
import { names, numberId, record, run, string } from './github.mts';
import { agentRole, isProtectedPath } from './pr-rules.mts';
import { assessEvidence, evidenceAllowsMerge } from './evidence.mts';
import { dependencies, APPROVAL_CHECK } from './queue.mts';
import { maintainer } from './delivery-authorization.mts';
import { parseClosingIssueNumbers } from './release-issues.mts';
import {
  planDelivery,
  classifyJobs,
  sha,
  evidenceFor,
  verificationComplete,
  type Observation,
  type ReviewFeedback,
} from './delivery.mts';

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

export interface PullReview {
  id: number;
  state: string;
  commitId: string;
  body: string;
  author: string;
  userId: number;
  submittedAt: string;
}
/** Only maintainer reviews count; issue comments and labels never become approval. */
export function reviewState(reviews: PullReview[], head: string) {
  const ordered = reviews
    .filter(
      (review) =>
        review.userId === maintainer.id &&
        (review.author === maintainer.login || !review.author) &&
        ['APPROVED', 'CHANGES_REQUESTED'].includes(review.state),
    )
    .sort((a, b) => a.submittedAt.localeCompare(b.submittedAt) || a.id - b.id);
  const latest = [...ordered].reverse()[0];
  let nativeApproved = false;
  let changesRequested: ReviewFeedback | undefined;
  if (latest?.state === 'APPROVED' && latest.commitId === head) nativeApproved = true;
  if (latest?.state === 'CHANGES_REQUESTED') {
    changesRequested = {
      id: latest.id,
      author: latest.author,
      commitId: latest.commitId,
      body: latest.body,
      comments: [],
    };
  }
  return { latest, nativeApproved, changesRequested };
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
    const author = string(record(p.user).login);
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
    const evidence = assessEvidence(body, { pr, head, base });
    const review = readReview(pr, head, author);
    const { ci, approved, risk, runId, runAttempt } = checksFor(
      pr,
      head,
      base,
      labels,
      p.changed_files,
      false,
      author,
      evidence.state === 'human_pending',
      review,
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
      evidence,
      ...(review.changesRequested ? { changesRequested: review.changesRequested } : {}),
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
    };
  }
  /** Only actual maintainer reviews count; comments and labels never become approval. */
  function readReview(pr: number, head: string, author: string) {
    const nativeMode = Boolean(agentRole(author));
    const reviews: PullReview[] = list('pulls/' + pr + '/reviews?per_page=100').map((review) => ({
      id: numberId(review.id),
      state: string(review.state),
      commitId: review.commit_id === null ? '' : string(review.commit_id ?? ''),
      body: string(review.body ?? ''),
      author: string(record(review.user).login ?? ''),
      userId: numberId(record(review.user).id),
      submittedAt: string(review.submitted_at ?? ''),
    }));
    const state = reviewState(reviews, head);
    if (state.changesRequested) {
      state.changesRequested.comments = list('pulls/' + pr + '/comments?per_page=100')
        .filter((comment) => comment.pull_request_review_id === state.changesRequested?.id)
        .slice(0, 20)
        .map((comment) => {
          const path = typeof comment.path === 'string' ? comment.path : '';
          const line = typeof comment.line === 'number' ? comment.line : 0;
          const body = string(comment.body ?? '').slice(0, 2000);
          return (path ? path + (line ? ':' + line : '') + ' — ' : '') + body;
        });
    }
    return {
      nativeMode,
      nativeApproved: state.nativeApproved,
      ...(state.nativeApproved && state.latest ? { approvedReviewId: state.latest.id } : {}),
      ...(state.changesRequested ? { changesRequested: state.changesRequested } : {}),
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
    author = '',
    humanAcceptance = false,
    review?: {
      nativeMode: boolean;
      nativeApproved: boolean;
      approvedReviewId?: number;
      changesRequested?: ReviewFeedback;
    },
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
      const cancelled = ['cancelled', 'timed_out', 'startup_failure', 'action_required'].includes(
        String(latest.conclusion),
      );
      ci =
        latest.status === 'completed'
          ? cancelled
            ? 'infrastructure'
            : classifyJobs(checks)
          : 'pending';
      if (latest.status === 'completed' && ci === 'pending') ci = 'infrastructure';
    }
    const checks = api('commits/' + head + '/check-runs?filter=latest&per_page=100');
    const decisionRequired = risk === 'protected' || risk === 'high' || humanAcceptance;
    const nativeMode = Boolean(review?.nativeMode ?? agentRole(author));
    const approvalEvents =
      nativeMode && decisionRequired ? ['pull_request_review'] : ['pull_request'];
    const approvalRuns = approvalEvents.flatMap((event) =>
      rows(
        api(
          'actions/workflows/agent-approval.yml/runs?event=' +
            event +
            '&head_sha=' +
            head +
            '&per_page=100',
        ).workflow_runs,
      ),
    );
    const linksFor = (run: Record<string, unknown>) => {
      const direct = Array.isArray(run.pull_requests) ? run.pull_requests.map(record) : [];
      if (direct.length || typeof run.check_suite_id !== 'number') return direct;
      try {
        const suite = api('check-suites/' + numberId(run.check_suite_id));
        return Array.isArray(suite.pull_requests) ? suite.pull_requests.map(record) : [];
      } catch {
        return [];
      }
    };
    const selectedGate = approvalRuns
      .map((run) => ({ run, links: linksFor(run) }))
      .filter(
        ({ run, links }) =>
          run.head_sha === head &&
          links.some(
            (link) =>
              link.number === pr &&
              record(link.head).sha === head &&
              record(link.base).sha === base,
          ),
      )
      .sort((a, b) => numberId(b.run.id) - numberId(a.run.id))[0];
    const gate = selectedGate?.run;
    const gateLinks = selectedGate?.links ?? [];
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
    interface ApprovalRecord {
      base: string;
      mode: 'native' | 'env';
      review?: number;
      run: number;
    }
    const approvalRecord = (): ApprovalRecord | undefined => {
      const name = 'cospace-approval/pr-' + pr;
      const check = rows(checks.check_runs)
        .filter(
          (c) =>
            c.name === name &&
            c.head_sha === head &&
            record(c.app).slug === 'github-actions' &&
            c.conclusion === 'success',
        )
        .sort((a, b) => numberId(b.id) - numberId(a.id))[0];
      if (!check) return undefined;
      const output = record(check.output);
      const title = typeof output.title === 'string' ? output.title : '';
      const fields = new Map<string, string>();
      for (const part of title.split(';')) {
        const index = part.indexOf('=');
        if (index > 0) fields.set(part.slice(0, index), part.slice(index + 1));
      }
      const baseValue = fields.get('base') ?? '';
      const mode = fields.get('mode');
      const runRaw = fields.get('run') ?? '';
      const reviewRaw = fields.get('review');
      if (!/^[a-f0-9]{40}$/u.test(baseValue) || (mode !== 'native' && mode !== 'env'))
        return undefined;
      if (!/^\d+$/u.test(runRaw)) return undefined;
      const review = reviewRaw && /^\d+$/u.test(reviewRaw) ? Number(reviewRaw) : undefined;
      if (mode === 'native' && !review) return undefined;
      return {
        base: baseValue,
        mode,
        ...(review ? { review } : {}),
        run: Number(runRaw),
      };
    };
    let human = true;
    if (decisionRequired && gate?.conclusion === 'success') {
      const recorded = approvalRecord();
      if (nativeMode) {
        const reviewRun = recorded
          ? approvalRuns.find(
              (run) =>
                numberId(run.id) === recorded.run &&
                run.event === 'pull_request_review' &&
                run.conclusion === 'success' &&
                run.head_sha === head,
            )
          : undefined;
        human = Boolean(
          review?.nativeApproved &&
          review.approvedReviewId !== undefined &&
          recorded &&
          recorded.mode === 'native' &&
          recorded.base === base &&
          recorded.review === review.approvedReviewId &&
          reviewRun,
        );
      } else {
        const decisions = list('actions/runs/' + numberId(gate.id) + '/approvals').filter((d) =>
          rows(d.environments).some((e) => e.name === 'agent-human-approval'),
        );
        human =
          decisions.length === 1 &&
          decisions[0]?.state === 'approved' &&
          record(decisions[0].user).id === 230938498 &&
          Boolean(
            recorded &&
            recorded.mode === 'env' &&
            recorded.base === base &&
            recorded.run === numberId(gate.id),
          );
      }
    } else if (decisionRequired) {
      human = false;
    }
    if (review?.changesRequested) human = false;
    const approved =
      human &&
      approval?.conclusion === 'success' &&
      risk !== 'unknown' &&
      gate?.conclusion === 'success' &&
      gateLinks.some(
        (link) =>
          link.number === pr && record(link.base).sha === base && record(link.head).sha === head,
      );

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
    const candidate = {
      ...observed,
      verification: Boolean(observed.verification && !verificationComplete(observed, data.tasks)),
    };
    const decision = planDelivery(candidate, data.tasks, Date.now());
    return (
      data.adopted === true &&
      admitted(candidate, head, requireApproval) &&
      !decision.tasks.some(
        (t) => t.pr === pr && t.head === head && ['defect', 'blocked'].includes(t.result),
      )
    );
  }
  return { pulls, observe, admission, standaloneAdmission, list, api };
}

/** Independent PR admission. The separate protected environment still decides approval. */
export function admitted(o: Observation, head: string, requireApproval: boolean) {
  const evidence = evidenceFor(o);
  return (
    o.head === head &&
    !o.verification &&
    !o.hold &&
    !o.behind &&
    !o.conflict &&
    !o.changesRequested &&
    o.dependencies.length === 0 &&
    o.candidate !== '' &&
    evidenceAllowsMerge(evidence, o.approved) &&
    o.ci === 'passed' &&
    o.risk !== 'unknown' &&
    (!requireApproval || o.approved)
  );
}
