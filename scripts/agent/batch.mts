import { reviewedHead, isBatchPullRequest, agentRole } from './pr-guard.mts';
import { github } from './delivery-github.mts';
import { decode } from './delivery-store.mts';
import { planDelivery, sha } from './delivery.mts';
import { devIdentity, identityTransport } from './identity.mts';
import {
  assessEvidence,
  carryForwardEvidence,
  completeEvidence,
  evidenceFromBody,
  withEvidence,
  type EvidenceAssessment,
} from './evidence.mts';
import {
  conflict,
  executorSlots,
  covered,
  fingerprint,
  fields,
  lease,
  preview,
} from './parallel.mts';
import { existsSync } from 'node:fs';
import { reports } from './report.mts';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { names, numberId, record, run, string } from './github.mts';
import {
  dependencies,
  latestChecks,
  mergeReadiness,
  plan,
  technicalStatus,
  repairState,
  type Item,
  type BatchPull,
} from './queue.mts';
import { parseClosingIssueNumbers } from './release-issues.mts';
import { reviewEvidence, syncIssueBranch, type SyncResult } from './worktree.mts';

const text = (value: unknown) => {
  const result = string(value).trim();
  if (!result) throw new Error('Missing required text');
  return result;
};
function choice(value: unknown, options: string[]) {
  const result = text(value);
  if (!options.includes(result)) throw new Error('Invalid issue classification');
  return result;
}

/** Build a portable handoff without executing instructions from the issue. */
export function intake(input: unknown) {
  const data = record(input);
  const area = choice(data.area, [
    'docs',
    'multiple',
    'site',
    'dsh',
    'extension',
    'companion',
    'infra',
  ]);
  const risk = choice(data.risk, ['low', 'normal', 'high']);
  const priority = choice(data.priority, ['p1', 'p2', 'p3']);
  if (
    !Array.isArray(data.dependencies) ||
    !Array.isArray(data.acceptance) ||
    !data.acceptance.length
  )
    throw new Error('Expected dependencies and checkable acceptance criteria');
  const deps = data.dependencies.map(numberId);
  const body = [
    'Priority: ' + priority,
    ...fields(data.write_scope, data.exclusive_resources),
    ...deps.map((id) => 'Blocked by #' + id),
    '## Problem',
    text(data.problem),
    '## Expected behavior',
    text(data.expected),
    '## Scope and paths',
    text(data.scope),
    '## Non-goals',
    text(data.exclusions),
    '## Acceptance',
    ...data.acceptance.map((value: unknown) => '- [ ] ' + text(value)),
    '## Verification',
    text(data.verification),
  ].join('\n\n');
  return {
    title: text(data.title),
    body,
    labels: ['area:' + area, 'risk:' + risk, deps.length ? 'agent:deferred' : 'agent:ready'],
  };
}
export function item(row: Record<string, unknown>): Item {
  const updated = Date.parse(string(row.updated_at));
  if (!Number.isFinite(updated) || !Array.isArray(row.assignees)) throw new Error('Invalid issue');
  return {
    number: numberId(row.number),
    labels: names(row.labels),
    body: string(row.body ?? ''),
    updated,
    assigned: row.assignees.length > 0,
  };
}
/** The trusted primary checkout, even when the batch CLI runs from a tooling worktree. */
function primaryCheckout() {
  const row = execFileSync('git', ['worktree', 'list', '--porcelain'], {
    cwd: process.cwd(),
    encoding: 'utf8',
  })
    .split('\n')
    .find((line) => line.startsWith('worktree '));
  if (!row) throw new Error('Missing primary checkout');
  return row.slice('worktree '.length).trim();
}

export interface BatchAdapters {
  admission?: (pr: number, head: string) => boolean;
  checkSync?: (pr: number, head: string) => void;
  /** Host capacity and optional user ceiling for each scheduling decision. */
  environment?: NodeJS.ProcessEnv;
  reportDirectory?: string;
  sync?: (issue: number, head: string, refresh: () => void) => SyncResult;
  readEvidence?: (
    issue: number,
    head: string,
    refresh: () => void,
  ) => { head: string; base: string; patch: string; files: string[] };
}

const worktreeRoot = () => join(homedir(), '.codex', 'worktrees');

/** The command, sync, evidence and merge adapters are replaceable for tests. */
export function batchClient(
  transportInput?: {
    run: (bin: string, args: string[]) => string;
    pages: (bin: string, route: string, previewOnly?: boolean) => Record<string, unknown>[];
  },
  adapters: BatchAdapters = {},
) {
  const transport =
    transportInput ??
    (identityTransport(devIdentity({ cwd: primaryCheckout() })) as unknown as {
      run: (bin: string, args: string[]) => string;
      pages: (bin: string, route: string, previewOnly?: boolean) => Record<string, unknown>[];
    });
  const identity = (transport as unknown as { identity?: ReturnType<typeof devIdentity> }).identity;
  const sync =
    adapters.sync ??
    ((issue: number, head: string, refresh: () => void) =>
      syncIssueBranch(
        primaryCheckout(),
        worktreeRoot(),
        issue,
        head,
        refresh,
        identity ? (cwd, args) => identity.git(args, { cwd }) : undefined,
      ));
  const readEvidence =
    adapters.readEvidence ??
    ((issue: number, head: string, refresh: () => void) =>
      reviewEvidence(primaryCheckout(), worktreeRoot(), issue, head, refresh));
  const gh = (...args: string[]) => transport.run('gh', args);
  const api = (route: string, ...args: string[]) =>
    record(JSON.parse(gh('api', 'repos/{owner}/{repo}/' + route, ...args)));
  function rest(route: string): unknown[] {
    const data: unknown = JSON.parse(gh('api', 'repos/{owner}/{repo}/' + route));
    if (!Array.isArray(data)) throw new Error('Invalid REST list');
    return data;
  }
  function detail(id: number) {
    const row = record(
      JSON.parse(
        gh(
          'pr',
          'view',
          String(id),
          '--json',
          'headRefOid,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup',
        ),
      ),
    );
    if (!Array.isArray(row.statusCheckRollup)) throw new Error('Invalid check list');
    const observed = row.statusCheckRollup.map((value: unknown) => {
      const check = record(value);
      return {
        name: string(check.name ?? check.context),
        conclusion: string(check.conclusion || check.state || 'PENDING'),
        at:
          typeof check.startedAt === 'string'
            ? check.startedAt
            : typeof check.completedAt === 'string'
              ? check.completedAt
              : '',
      };
    });
    // Label and body edits restart the approval suite, so GitHub returns every
    // past run. Only the newest run per check name describes the current head.
    const checks = latestChecks(observed).map(({ name, conclusion, at }) => ({
      name,
      conclusion,
      at,
    }));
    const approvalCheck = checks.find((entry) => entry.name === 'Check human approval');
    const approval: 'pass' | 'wait' | 'fail' =
      approvalCheck === undefined
        ? 'wait'
        : approvalCheck.conclusion === 'SUCCESS'
          ? 'pass'
          : ['PENDING', 'QUEUED', 'IN_PROGRESS', 'WAITING'].includes(approvalCheck.conclusion)
            ? 'wait'
            : 'fail';
    return {
      head: string(row.headRefOid),
      mergeable: string(row.mergeable),
      mergeState: string(row.mergeStateStatus),
      review: string(row.reviewDecision ?? ''),
      checks,
      approval,
      status: technicalStatus(
        checks,
        string(row.mergeable),
        string(row.mergeStateStatus),
        string(row.reviewDecision ?? ''),
      ),
    };
  }

  function submitEvidence(
    issue: number,
    pr: number,
    head: string,
    input: unknown,
    currentBody: string,
    baseSha: string,
  ) {
    if (!/^[a-f0-9]{40}$/u.test(head)) throw new Error('Invalid head SHA');
    const actual = readEvidence(issue, head, () => {
      transport.run('git', ['fetch', 'origin', '--prune']);
    });
    if (actual.head !== head) throw new Error('Review evidence does not match the head');
    const evidence = completeEvidence(input, { pr, head, base: baseSha, patch: actual.patch });
    const updated = withEvidence(currentBody, evidence);
    const assessment = assessEvidence(updated, { pr, head, base: baseSha });
    if (assessment.state !== 'complete' && assessment.state !== 'human_pending')
      throw new Error(assessment.problems.join('; ') || 'Incomplete evidence');
    api('pulls/' + pr, '-X', 'PATCH', '-f', 'body=' + updated);
    const fresh = api('pulls/' + pr);
    if (
      record(fresh.head).sha !== head ||
      fresh.body !== updated ||
      fresh.state !== 'open' ||
      fresh.auto_merge != null ||
      fresh.draft !== false
    )
      throw new Error('Evidence invalidated');
    return assessment;
  }

  function candidates(limit: number, focus?: Set<number>, previewOnly = false) {
    const issues = transport
      .pages('gh', 'issues?state=open', previewOnly)
      .filter((row) => !row.pull_request)
      .map(item);
    const completed = new Set<number>();
    for (const issue of issues) {
      if (issue.labels.includes('release:pending')) completed.add(issue.number);
    }
    const relevant = focus ? issues.filter((row) => focus.has(row.number)) : issues;
    for (const id of new Set(
      relevant
        .filter((issue) =>
          issue.labels.some((label) =>
            ['agent:ready', 'agent:deferred', 'agent:in-progress', 'agent:pr-open'].includes(label),
          ),
        )
        .flatMap((issue) => dependencies(issue.body)),
    )) {
      if (!Number.isSafeInteger(id) || id <= 0 || issues.some((issue) => issue.number === id))
        continue;
      let dep;
      try {
        dep = api('issues/' + id);
      } catch {
        continue;
      }
      if (!dep.pull_request && dep.state === 'closed' && dep.state_reason === 'completed')
        completed.add(id);
    }
    const prs: BatchPull[] = transport
      .pages('gh', 'pulls?base=dev&state=open', previewOnly)
      .map((row) => {
        const head = record(row.head);
        const number = numberId(row.number);
        const labels = names(row.labels);
        const body = string(row.body ?? '');
        const sha = string(head.sha);
        const draft =
          row.auto_merge != null ||
          row.draft !== false ||
          !head.repo ||
          text(record(head.repo).full_name) !== text(record(record(row.base).repo).full_name);
        const evidencePresent =
          reviewedHead(body, sha) || body.includes('<!-- cospace-evidence-start -->');
        const stale =
          !draft &&
          (!focus || relevant.some((i) => head.ref === 'codex/issue-' + i.number)) &&
          labels.includes('agent:pr-open') &&
          (!evidencePresent || detail(number).status !== 'review');
        return {
          number,
          labels,
          draft,
          author: string(record(row.user).login),
          branch: string(head.ref),
          head: sha,
          body,
          stale,
        };
      });
    return { issues, completed, prs, tasks: plan(relevant, prs, completed, Date.now(), limit) };
  }
  // Keep the planner's PR prefix. Fill remaining slots from compatible waves.
  function selection(limit: number, slots: number, previewOnly = false) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('Invalid batch size');
    const { issues, tasks, completed } = candidates(50, undefined, previewOnly);
    if (slots === 1 || tasks.length <= limit)
      return { issues, completed, tasks: tasks.slice(0, limit) };
    const waves = preview(issues, tasks, completed, slots).groups;
    const order = waves.flatMap((group) => group.tasks.map((task) => task.issue));
    const prefix = tasks
      .slice(0, limit)
      .filter((task) => task.pr)
      .map((task) => task.issue);
    const selected = new Set([...new Set([...prefix, ...order])].slice(0, limit));
    return { issues, completed, tasks: tasks.filter((task) => selected.has(task.issue)) };
  }
  function snapshot(limit: number) {
    return candidates(limit).tasks;
  }

  const flow = [
    'agent:ready',
    'agent:pr-open',
    'agent:in-progress',
    'agent:review',
    'agent:conflict',
    'agent:changes-requested',
    'agent:deferred',
    'agent:approved',
  ];
  function move(id: number, labels: string[], state: string, extra: string[] = []) {
    const pull = labels.includes('agent:batch') || extra.includes('agent:batch');
    const add = [state, ...extra].filter((label) => !labels.includes(label));
    const remove = labels.filter(
      (label) => (flow.includes(label) && label !== state) || (pull && label === 'human-approved'),
    );
    if (add.length || remove.length)
      gh(
        pull ? 'pr' : 'issue',
        'edit',
        String(id),
        ...(add.length ? ['--add-label', add.join(',')] : []),
        ...(remove.length ? ['--remove-label', remove.join(',')] : []),
      );
  }

  function readinessSnapshot(pr: number) {
    const row = api('pulls/' + pr);
    const branch = record(row.head);
    const base = record(row.base);
    const body = string(row.body ?? '');
    const labels = names(row.labels);
    const full = string(record(base.repo).full_name);
    const links = parseClosingIssueNumbers(body);
    let issueLabels: string[] = [];
    if (links.length === 1) issueLabels = names(api('issues/' + links[0]).labels);
    const branchName = text(branch.ref);
    const standalone =
      links.length === 0 &&
      !isBatchPullRequest({ branch: branchName, labels, body }) &&
      !labels.some((l) => l.startsWith('agent:')) &&
      !agentRole(text(record(row.user).login)) &&
      !body.includes('<!-- cospace-review');
    const current = detail(pr);
    const [owner, name] = full.split('/');
    if (!owner || !name) throw new Error('Invalid repository');
    const query =
      'query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){pullRequest(number:$number){reviewThreads(first:100){pageInfo{hasNextPage} nodes{isResolved}}}}}';
    const response = record(
      JSON.parse(
        gh(
          'api',
          'graphql',
          '-f',
          'query=' + query,
          '-f',
          'owner=' + owner,
          '-f',
          'repo=' + name,
          '-F',
          'number=' + String(pr),
        ),
      ),
    );
    const threads = record(
      record(record(record(response.data).repository).pullRequest).reviewThreads,
    );
    if (!Array.isArray(threads.nodes)) throw new Error('Invalid review discussion data');
    if (threads.pageInfo !== undefined && record(threads.pageInfo).hasNextPage === true)
      throw new Error('Too many review discussions to verify');
    const unresolvedDiscussions = threads.nodes.filter(
      (node) => record(node).isResolved === false,
    ).length;
    return {
      row,
      full,
      branchName,
      snapshot: {
        standalone,
        number: pr,
        state: string(row.state).toUpperCase(),
        merged: row.merged === true,
        draft: row.draft === true,
        base: string(base.ref),
        sameRepo: text(record(branch.repo).full_name) === full,
        head: current.head || string(branch.sha),
        body,
        labels,
        issueLabels,
        mergeable: current.mergeable,
        mergeState: current.mergeState,
        reviewDecision: current.review,
        checks: current.checks,
        unresolvedDiscussions,
      },
      link: 'https://github.com/' + full + '/pull/' + pr,
      managed: labels.includes('agent:batch'),
    };
  }

  function readiness(pr: number) {
    if (!Number.isSafeInteger(pr) || pr < 1) throw new Error('Invalid pull request');
    const { snapshot, link, managed, row, full, branchName } = readinessSnapshot(pr);
    const links = parseClosingIssueNumbers(snapshot.body);
    const standalone = snapshot.standalone;
    const linked = links.length === 1 && branchName === 'codex/issue-' + links[0];
    const client = github(full, 'gh', transport.run);
    let admission = false;
    if (
      standalone &&
      snapshot.base === 'dev' &&
      snapshot.sameRepo &&
      snapshot.state === 'OPEN' &&
      row.auto_merge == null &&
      row.draft === false &&
      record(row.head).sha === snapshot.head
    ) {
      const base = text(record(row.base).sha);
      admission = client.standaloneAdmission(
        pr,
        snapshot.head,
        base,
        [...snapshot.labels, ...snapshot.issueLabels],
        row.changed_files,
      );
      const after = api('pulls/' + pr);
      admission =
        admission &&
        record(after.head).sha === snapshot.head &&
        record(after.base).sha === base &&
        record(after.head).ref === branchName &&
        record(after.base).ref === snapshot.base &&
        after.state === 'open' &&
        after.draft === false &&
        after.auto_merge == null &&
        after.body === row.body &&
        names(after.labels).join() === snapshot.labels.join();
    } else if (
      !standalone &&
      managed &&
      linked &&
      snapshot.state === 'OPEN' &&
      snapshot.sameRepo &&
      snapshot.base === 'dev'
    ) {
      admission =
        adapters.admission?.(pr, snapshot.head) ?? client.admission(pr, snapshot.head, true);
    }
    const result = mergeReadiness(snapshot, admission);
    if (!standalone && !linked)
      result.blockers.unshift({
        code: 'link',
        message: 'Check the closing issue and branch identity.',
      });
    if (!standalone && !managed)
      result.blockers.unshift({
        code: 'unmanaged',
        message: 'The pull request has no agent:batch label.',
      });
    return {
      pr,
      head: snapshot.head,
      link,
      ready: result.blockers.length === 0,
      blockers: result.blockers,
    };
  }

  function active(id: number) {
    const row = api('issues/' + id);
    const issue = item(row);
    if (
      row.state !== 'open' ||
      row.pull_request ||
      issue.assigned ||
      issue.labels.some((label) =>
        ['tracker', 'agent:blocked', 'do-not-merge', 'release:pending', 'needs-human'].includes(
          label,
        ),
      )
    )
      throw new Error('Issue is not actionable');
    return issue;
  }

  /** Commands never approve, enable auto-merge, merge, publish or close an issue. */
  function execute(args: string[]) {
    const [action = 'plan', first, second, head, round] = args;
    const tracking = args.indexOf('--report');
    const store = reports(adapters.reportDirectory);
    const key = args[tracking + 1];
    const tracked = tracking < 0 ? undefined : store.command([text(key)]);
    const entry =
      typeof tracked === 'object'
        ? tracked.items.find((row) => row.issue === Number(first))
        : undefined;
    if (
      tracking >= 0 &&
      (!entry ||
        !tracked ||
        typeof tracked === 'string' ||
        tracked.endedAt ||
        tracking !== args.length - 2 ||
        !['claim', 'submit', 'advance', 'pass', 'repair', 'sync'].includes(action) ||
        tracking !==
          (action === 'claim'
            ? 2
            : ['submit', 'sync'].includes(action)
              ? 4
              : action === 'repair'
                ? 6
                : 5) ||
        (entry.pr && Number(second) !== entry.pr) ||
        (action === 'submit' &&
          entry.state === 'planned' &&
          (!entry.pr || tracked.plan.find((t) => t.issue === entry.issue)?.head !== head)) ||
        (action === 'claim' && tracked.plan.find((t) => t.issue === entry.issue)?.pr !== 0) ||
        (action === 'claim' && entry.state !== 'planned') ||
        (action === 'submit' && !['working', 'planned'].includes(entry.state)) ||
        (['advance', 'sync'].includes(action) && entry.state !== 'waiting') ||
        (['advance', 'repair', 'pass', 'sync'].includes(action) &&
          entry.submittedHead &&
          entry.submittedHead !== head) ||
        (action === 'claim' &&
          tracked.serial &&
          tracked.items.some((i) => i.state === 'working')) ||
        (['advance', 'repair'].includes(action) && entry.repairs !== Number(round)) ||
        (action === 'pass' && entry.state !== 'reviewing') ||
        (action === 'repair' &&
          entry.state !== 'reviewing' &&
          !(entry.state === 'waiting' && args[5] === 'ci')))
    )
      throw new Error('Reconcile batch report before continuing');
    function event(name: string, ...extra: string[]) {
      if (entry) store.command([text(key), 'event', String(entry.issue), name, ...extra]);
    }
    function failure(reason: string) {
      if (entry)
        store.command([
          text(key),
          'set',
          String(entry.issue),
          entry.repairs >= 2 ? 'deferred' : 'failed',
          String(entry.pr),
          '-',
          entry.tests,
          reason === 'ci' ? 'fail' : entry.ci,
          String(entry.repairs),
          reason,
        ]);
    }
    if (action === 'recover') {
      if (args.length !== 2) throw new Error('Expected recover ID');
      return store.recover(text(first), (issue) => fingerprint(active(issue).body));
    }
    if (action === 'parallel' || action === 'dispatch' || action === 'schedule') {
      if (args.length > 3 || args.includes('--record'))
        throw new Error('Read-only preview or dispatch');
      const capacity = executorSlots(second, adapters.environment ?? process.env);
      if (action === 'parallel') {
        const { issues, tasks, completed } = selection(Number(first ?? 3), capacity, true);
        return preview(issues, tasks, completed, capacity);
      }
      const report = store.command([text(first), 'json']);
      if (typeof report === 'string' || report.endedAt) throw new Error('Expected active report');
      const slots = report.serial ? 1 : capacity;
      const running = report.items.filter((row) => row.state === 'working');
      if (running.length >= slots || !report.items.some((row) => row.state === 'planned')) {
        if (action === 'schedule') store.observeBlocking(report, new Set());
        return [];
      }
      const focus = new Set(
        report.items
          .filter((row) => ['working', 'planned'].includes(row.state))
          .map((row) => row.issue),
      );
      const { issues, completed, tasks } = candidates(50, focus);
      const selectable = report.plan
        .flatMap((task) => {
          const state = report.items.find((row) => row.issue === task.issue)?.state;
          if (state !== 'working' && state !== 'planned') return [];
          const item = issues.find((i) => i.number === task.issue);
          const live = tasks.find((i) => i.issue === task.issue);
          if (
            !item ||
            task.digest !== fingerprint(item.body) ||
            dependencies(item.body).some((id) => !completed.has(id)) ||
            (state === 'planned' &&
              (!live ||
                live.action !== task.action ||
                live.head !== task.head ||
                live.pr !== task.pr))
          ) {
            if (state === 'working') throw new Error('Reconcile active reservation');
            return [];
          }
          return [{ ...task, head: task.head ?? '', running: state === 'working' }];
        })
        .sort((a, b) => Number(b.running) - Number(a.running));
      const { groups } = preview(issues, selectable, completed, slots);
      const group = groups[0];
      if (running.some((row) => !group?.tasks.some((task) => task.issue === row.issue)))
        throw new Error('Reconcile conflicting active reservations');
      if (action === 'schedule') {
        const activeTasks = group?.tasks.slice(0, running.length) ?? [];
        const blocked = groups
          .flatMap((wave) => wave.tasks)
          .filter((task) =>
            activeTasks.some((worker) => conflict(worker.reservation, task.reservation)),
          );
        store.observeBlocking(report, new Set(blocked.map((task) => task.issue)));
      }
      return group?.tasks.slice(running.length) ?? [];
    }
    if (action === 'retry') {
      // The coordinator alone admits one bounded attempt after a fresh reservation check.
      if (args.length !== 5) throw new Error('Expected retry ID I SLOTS SHA-or-dash');
      const id = text(first);
      const report = store.command([id]);
      if (typeof report === 'string' || report.endedAt) throw new Error('Expected active report');
      const issue = numberId(Number(second));
      const row = report.items.find((i) => i.issue === issue);
      const running = report.items.filter((i) => i.state === 'working' && i.issue !== issue);
      const capacity = executorSlots(head, adapters.environment ?? process.env);
      const slots = report.serial ? 1 : capacity;
      if (
        !row ||
        row.state !== 'failed' ||
        row.repairs >= 2 ||
        !['ci', 'tests', 'review', 'conflict'].includes(row.reason)
      )
        throw new Error('Repair not authorized');
      if (running.length >= slots) return 'busy';
      const ids = [...running.map((i) => i.issue), issue];
      const { issues, completed, tasks, prs } = candidates(50, new Set(ids));
      const reservations = ids.map((n) => {
        const task = report.plan.find((t) => t.issue === n);
        const current = issues.find((i) => i.number === n);
        if (
          !task ||
          !current ||
          current.assigned ||
          task.digest !== fingerprint(current.body) ||
          dependencies(current.body).some((dep) => !completed.has(dep))
        )
          throw new Error('Reconcile repair reservation');
        return { ...task, head: task.head ?? '' };
      });
      const live = tasks.find((t) => t.issue === issue);
      const current = active(issue);
      if (
        fingerprint(current.body) !== report.plan.find((t) => t.issue === issue)?.digest ||
        (row.pr
          ? live?.pr !== row.pr || live.head !== round || live.action !== 'repair'
          : round !== '-' ||
            !current.labels.includes('agent:in-progress') ||
            prs.some(
              (pr) =>
                pr.branch === 'codex/issue-' + issue ||
                parseClosingIssueNumbers(pr.body).includes(issue),
            ))
      )
        throw new Error('Reconcile repair target');
      if (preview(issues, reservations, completed, slots).groups.length !== 1) return 'busy';
      store.command([
        id,
        'set',
        String(issue),
        'working',
        String(row.pr ?? '-'),
        '-',
        'unknown',
        'unknown',
        String(row.repairs + 1),
        'unknown',
      ]);
      return { issue, repairs: row.repairs + 1 };
    }
    if (action === 'scope') {
      const issue = active(numberId(Number(first)));
      const report = reports(adapters.reportDirectory).command([text(head), 'json']);
      if (
        typeof report === 'string' ||
        report.endedAt ||
        report.plan.find((row) => row.issue === issue.number)?.digest !== fingerprint(issue.body)
      )
        throw new Error('Changed reservation');
      const cwd = text(second);
      const git = (...parts: string[]) =>
        execFileSync('git', ['-C', cwd, ...parts], { encoding: 'utf8' });
      if (git('branch', '--show-current').trim() !== 'codex/issue-' + issue.number)
        throw new Error('Unexpected branch');
      const names =
        git('diff', '--no-renames', '--name-only', '-z', 'origin/dev...HEAD') +
        git('diff', '--no-renames', '--name-only', '-z', 'HEAD') +
        git('ls-files', '--others', '--exclude-standard', '-z');
      if (!covered(issue.body, names.split('\0').filter(Boolean)))
        throw new Error('Stop and recheck reservation');
      return true;
    }
    // Only a live batch can remove reviewed work. Keep stdout reserved for the plan.
    if (action === 'plan' && second === '--record') {
      executorSlots(head, adapters.environment ?? process.env);
      if (args.length > 4 || !first || !/^(?:[1-9]|[1-4][0-9]|50)$/u.test(first))
        throw new Error('Invalid batch size');
      const summary = transport.run(process.execPath, [
        'scripts/agent/worktree.mts',
        'sweep',
        '--apply',
      ]);
      console.error(summary);
    }
    if (action === 'create') {
      const proposal = intake(JSON.parse(readFileSync(text(first), 'utf8')));
      if (second !== '--apply') return proposal;
      if (transport.pages('gh', 'issues?state=open').some((row) => row.title === proposal.title))
        throw new Error('Duplicate open title');
      return gh(
        'issue',
        'create',
        '--title',
        proposal.title,
        '--body',
        proposal.body,
        '--label',
        proposal.labels.join(','),
      );
    }
    if (action === 'report') return reports(adapters.reportDirectory).command(args.slice(1));
    if (action === 'plan') {
      const { issues, tasks } = selection(
        Number(first ?? 3),
        executorSlots(head, adapters.environment ?? process.env),
      );
      if (second !== '--record') return tasks;
      return reports(adapters.reportDirectory).start(
        tasks.map((task) => ({
          ...task,
          digest: fingerprint(issues.find((item) => item.number === task.issue)?.body ?? ''),
        })),
      );
    }
    if (action === 'readiness') {
      if (args.length !== 2) throw new Error('Invalid readiness arguments');
      return readiness(Number(first));
    }
    const id = numberId(Number(first));
    const issue = active(id);
    if (action === 'claim') {
      const task = snapshot(50).find((entry) => entry.issue === id);
      if (
        entry &&
        typeof tracked === 'object' &&
        tracked.plan.find((t) => t.issue === id)?.digest !== fingerprint(issue.body)
      )
        throw new Error('Changed reservation');
      if (!task || task.pr) throw new Error('No claimable task');
      move(id, issue.labels, 'agent:in-progress');
      event('start');
      return task;
    }
    if (action === 'defer' && !second) {
      if (!issue.labels.includes('agent:in-progress')) throw new Error('Not claimed');
      move(id, issue.labels, 'agent:deferred');
      return 'deferred';
    }
    const pr = numberId(Number(second));
    const row = api('pulls/' + pr);
    const branch = record(row.head);
    const base = record(row.base);
    const body = string(row.body ?? '');
    const labels = names(row.labels);
    const links = parseClosingIssueNumbers(body);
    if (
      row.state !== 'open' ||
      row.auto_merge != null ||
      row.draft !== false ||
      base.ref !== 'dev' ||
      text(record(branch.repo).full_name) !== text(record(base.repo).full_name) ||
      branch.ref !== 'codex/issue-' + id ||
      !head ||
      !/^[a-f0-9]{40}$/u.test(head) ||
      branch.sha !== head ||
      links.length !== 1 ||
      links[0] !== id ||
      !body.split(/\r?\n/u).includes('Closes #' + id) ||
      labels.some((label) => ['needs-human', 'agent:blocked', 'do-not-merge'].includes(label))
    )
      throw new Error('PR identity, state or head changed');
    if (
      !issue.labels.some((label) =>
        ['agent:in-progress', 'agent:pr-open', 'agent:deferred'].includes(label),
      )
    )
      throw new Error('Missing claim');
    const risk = issue.labels.filter((label) => label.startsWith('risk:'));
    if (action === 'submit') {
      const evidenceFile = round && round !== '--report' ? round : '';
      const baseSha = evidenceFile ? sha(record(base).sha) : '';
      let submitted: EvidenceAssessment | undefined;
      if (evidenceFile) {
        submitted = submitEvidence(
          id,
          pr,
          head,
          JSON.parse(readFileSync(evidenceFile, 'utf8')),
          body,
          baseSha,
        );
      }
      if (submitted) {
        move(pr, labels, 'agent:pr-open', ['agent:batch', ...risk]);
        move(id, issue.labels, 'agent:pr-open');
        event('submitted', String(pr), head);
        return { action: 'submit', pr, head, base: baseSha, evidence: submitted.state };
      }
      // Legacy audit flow without delivery evidence; new work always supplies evidence.
      move(pr, labels, 'agent:review', ['agent:batch', ...risk]);
      move(id, issue.labels, 'agent:pr-open');
      event('submitted', String(pr), head);
      return 'review';
    }
    if (action === 'evidence') {
      if (!round || round === '--report') {
        return reviewEvidence(
          primaryCheckout(),
          join(homedir(), '.codex', 'worktrees'),
          id,
          head,
          () => {
            transport.run('git', ['fetch', 'origin', '--prune']);
          },
        );
      }
      const baseSha = sha(record(base).sha);
      const evidence = submitEvidence(
        id,
        pr,
        head,
        JSON.parse(readFileSync(round, 'utf8')),
        body,
        baseSha,
      );
      move(pr, labels, 'agent:pr-open', ['agent:batch', ...risk]);
      if (entry) event('submitted', String(pr), head);
      return {
        action: 'evidence',
        pr,
        head,
        base: baseSha,
        state: evidence.state,
        human: evidence.human,
      };
    }
    if (!labels.includes('agent:batch') && action !== 'submit') throw new Error('Unmanaged PR');
    if (action === 'sync') {
      if (adapters.checkSync) adapters.checkSync(pr, head);
      else {
        const observation = github(
          string(record(base.repo).full_name),
          'gh',
          transport.run,
        ).observe(pr);
        const ledger = decode(
          JSON.parse(
            gh(
              'api',
              'repos/{owner}/{repo}/contents/delivery.json?ref=cospace-delivery-state',
              '-H',
              'Accept: application/vnd.github.raw+json',
            ),
          ),
        );
        const task = planDelivery(observation, ledger.tasks, Date.now()).tasks.find(
          (t) => t.kind === 'sync',
        );
        if (
          !ledger.adopted ||
          observation.head !== head ||
          !task ||
          task.result ||
          task.until <= Date.now() ||
          task.owner !== process.env.COSPACE_WORKER ||
          String(task.attempt) !== process.env.COSPACE_ATTEMPT ||
          task.id !== process.env.COSPACE_TASK
        )
          throw Error('Current sync lease required');
      }
      const attempts = rest('issues/' + pr + '/comments?per_page=100').filter((entry) =>
        text(record(entry).body).includes('<!-- cospace-sync ' + head + ' '),
      ).length;
      if (attempts >= 2) return { action: 'limit', head, attempts };
      const result = sync(id, head, () => {
        transport.run('git', ['fetch', 'origin', '--prune']);
      });
      if (result.action === 'conflict') {
        move(pr, labels, 'agent:conflict');
        return result;
      }
      if (result.action === 'synced') {
        let carried = '';
        if (
          result.head &&
          result.base &&
          result.patch &&
          result.previousPatch &&
          result.patch === result.previousPatch &&
          result.patchChanged === false &&
          result.scope !== 'full'
        ) {
          const oldBase = typeof record(base).sha === 'string' ? sha(record(base).sha) : '';
          const previous = evidenceFromBody(body, {
            pr,
            head,
            base: oldBase,
          });
          if (previous) {
            const rebound = carryForwardEvidence(previous, {
              pr,
              head: result.head,
              base: result.base,
              patch: result.patch,
            });
            if (rebound) {
              const updated = withEvidence(body, rebound);
              api('pulls/' + pr, '-X', 'PATCH', '-f', 'body=' + updated);
              carried = rebound.head;
            }
          }
        }
        const fresh = api('pulls/' + pr);
        if (record(fresh.head).sha !== result.head || fresh.body === undefined)
          throw new Error('Head moved during sync');
        if (entry) {
          if (!result.head || record(fresh.head).sha !== result.head)
            throw new Error('Head moved during sync');
          event('submitted', String(pr), result.head);
        }
        move(pr, names(fresh.labels), 'agent:pr-open', [
          'agent:batch',
          ...issue.labels.filter((label) => label.startsWith('risk:')),
        ]);
        move(id, issue.labels, 'agent:pr-open');
        gh(
          'pr',
          'comment',
          String(pr),
          '--body',
          'Delivery sync: merged dev ' +
            result.dev +
            ' into ' +
            result.previousHead +
            ', creating ' +
            result.head +
            '. The patch is ' +
            (result.patchChanged ? 'changed' : 'identical') +
            '; review scope is ' +
            result.scope +
            '. The previous review receipt and approval are invalid.' +
            (carried
              ? '\n\nDelivery evidence with the identical patch was carried to the new head/base; no new test run was claimed.'
              : '') +
            '\n\n' +
            '<!-- cospace-sync ' +
            [result.previousHead, result.head, result.base, result.patch, result.scope].join(' ') +
            ' -->',
        );
      }
      if (result.action === 'race') {
        gh(
          'pr',
          'comment',
          String(pr),
          '--body',
          'Delivery sync stopped: the head or dev changed during the merge. Refresh the task before retrying. No push was made.\n\n' +
            '<!-- cospace-sync ' +
            head +
            ' ' +
            head +
            ' race -->',
        );
      }
      return result;
    }
    if (action === 'defer' || action === 'repair') {
      const state =
        action === 'defer' ? 'agent:deferred' : repairState(args[5] ?? 'changes', Number(round));
      move(pr, labels, state);
      if (state === 'agent:deferred') move(id, issue.labels, state);
      failure(args[5] === 'ci' ? 'ci' : 'review');
      return state;
    }
    const checks = detail(pr);
    if (checks.head !== head) throw new Error('Head moved during review');
    if (action === 'status') return checks.status;
    if (action === 'advance') {
      if (checks.status === 'review') event('review');
      if (checks.status === 'wait' || checks.status === 'review') return checks.status;
      if (checks.status === 'conflict' && checks.mergeState === 'BEHIND') return 'behind';
      if (checks.status === 'failed') return 'investigate';
      const state = repairState(checks.status, Number(round));
      move(pr, labels, state);
      if (state === 'agent:deferred') move(id, issue.labels, state);
      failure(checks.status === 'conflict' ? 'conflict' : 'review');
      return state;
    }
    if (
      action !== 'pass' ||
      checks.status !== 'review' ||
      !labels.includes('agent:review') ||
      !round
    )
      throw new Error('Current technical checks and review report required');
    const evidence = record(JSON.parse(readFileSync(round, 'utf8')));
    if (evidence.head !== head || evidence.issue !== id || evidence.verdict !== 'pass')
      throw new Error('Review is for a different revision or did not pass');
    const reviewedBase = text(evidence.base);
    const patch = text(evidence.patch);
    if (!/^[a-f0-9]{40,64}$/u.test(reviewedBase)) throw new Error('Invalid reviewed base');
    if (!/^[a-f0-9]{64}$/u.test(patch)) throw new Error('Invalid patch fingerprint');
    const actual = readEvidence(id, head, () => {
      transport.run('git', ['fetch', 'origin', '--prune']);
    });
    if (actual.head !== head || actual.base !== reviewedBase || actual.patch !== patch)
      throw new Error('Review evidence does not match the head');
    const report = ['acceptance', 'tests', 'failurePaths', 'risks']
      .map((field) => '**' + field + '**\n' + text(evidence[field]))
      .join('\n\n');
    if (parseClosingIssueNumbers(report).length || report.includes('<!--'))
      throw new Error('Invalid review evidence');
    const original = body.replace(
      /\n<!-- cospace-review-start -->[\s\S]*?<!-- cospace-reviewed [a-f0-9]{40} -->/gu,
      '',
    );
    if (original.includes('<!-- cospace-review-start -->'))
      throw new Error('Ambiguous prior review receipt');
    const updated =
      original +
      '\n<!-- cospace-review-start -->\n### Batch review\n' +
      '**reviewedBase**\n' +
      reviewedBase +
      '\n\n' +
      '**patchFingerprint**\n' +
      patch +
      '\n\n' +
      report +
      '\n<!-- cospace-reviewed ' +
      head +
      ' -->';
    api('pulls/' + pr, '-X', 'PATCH', '-f', 'body=' + updated);
    const fresh = api('pulls/' + pr);
    if (
      record(fresh.head).sha !== head ||
      fresh.body !== updated ||
      fresh.state !== 'open' ||
      fresh.auto_merge != null ||
      names(fresh.labels).some((label) =>
        [
          'needs-human',
          'agent:blocked',
          'do-not-merge',
          'agent:conflict',
          'agent:changes-requested',
          'agent:deferred',
        ].includes(label),
      ) ||
      !names(fresh.labels).includes('agent:review')
    )
      throw new Error('Review invalidated');
    move(pr, names(fresh.labels), 'agent:pr-open');
    if (entry)
      store.command([
        text(key),
        'set',
        String(id),
        'reviewed',
        String(pr),
        text(head),
        'pass',
        'pass',
        String(entry.repairs),
        'unknown',
      ]);
    return 'reviewed';
  }
  return execute;
}
if (import.meta.main) {
  const args = process.argv.slice(2);
  try {
    const [action, mode] = args;
    if (['claim', 'pass', 'repair', 'advance', 'defer'].includes(action ?? '')) {
      const claim = action === 'claim';
      const id = claim ? args[2] : process.env.COSPACE_TASK;
      const attempt = Number(claim ? args[3] : process.env.COSPACE_ATTEMPT);
      const ledger = decode(
        JSON.parse(
          identityTransport(devIdentity({ cwd: process.cwd() })).run('gh', [
            'api',
            'repos/{owner}/{repo}/contents/delivery.json?ref=cospace-delivery-state',
            '-H',
            'Accept: application/vnd.github.raw+json',
          ]),
        ),
      );
      const task = ledger.tasks.find((t) => t.id === id);
      if (
        !ledger.adopted ||
        !task ||
        task.attempt !== attempt ||
        !task.owner ||
        task.result ||
        task.until <= Date.now() ||
        task.issue !== Number(mode) ||
        (claim
          ? task.kind !== 'develop'
          : task.owner !== process.env.COSPACE_WORKER ||
            task.pr !== Number(args[2]) ||
            task.head !== args[3] ||
            (action === 'pass' && task.kind !== 'audit'))
      )
        throw Error('Current delivery lease required');
      if (claim) args.splice(2, 2);
    }
    const guarded =
      action === 'coordinator' ||
      action === 'claim' ||
      action === 'recover' ||
      action === 'retry' ||
      action === 'schedule' ||
      (action === 'plan' && args.includes('--record')) ||
      (action === 'report' && ['set', 'finish', 'event'].includes(args[2] ?? '')) ||
      ['submit', 'advance', 'repair', 'pass', 'defer', 'sync'].includes(action ?? '');
    if (guarded) {
      const directory = run('git', ['rev-parse', '--path-format=absolute', '--git-common-dir']);
      if (action === 'coordinator') {
        if (mode !== 'begin' && mode !== 'end') throw new Error('Expected begin or end');
        console.log(lease(directory, mode, process.env.COSPACE_COORDINATOR));
        process.exit(0);
      }
      if (process.env.COSPACE_COORDINATOR || existsSync(join(directory, 'cospace-coordinator')))
        lease(directory, 'check', process.env.COSPACE_COORDINATOR);
    }
    const output = batchClient()(args);
    console.log(
      args[0] === 'report' && typeof output === 'string' ? output : JSON.stringify(output, null, 2),
    );
  } catch (error) {
    if (args[0] !== 'report' && !args.includes('--record')) throw error;
    console.error(
      'Batch report failed. Verify the plan, fields and local storage before continuing.',
    );
    process.exitCode = 1;
  }
}
