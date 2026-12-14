import { reports } from './report.mts';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { names, numberId, pages, record, run, string } from './github.mts';
import {
  dependencies,
  plan,
  queueOrder,
  technicalStatus,
  repairState,
  type Item,
  type BatchPull,
} from './queue.mts';
import {
  deliveryState,
  isQueueHeadState,
  requiresHumanApproval,
  reviewedHead,
} from './pr-guard.mts';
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

/** One managed pull request considered by the delivery queue. */
interface QueuePull {
  number: number;
  labels: string[];
  head: string;
  body: string;
  branch: string;
  draft: boolean;
  issue: number;
  issueLabels: string[];
  issueBody: string;
  priority: number;
  dependenciesDone: boolean;
  eligible: boolean;
  files: string[];
  mergeState: string;
  status: ReturnType<typeof technicalStatus>;
  approval: 'pass' | 'wait' | 'fail';
  needsApproval: boolean;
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
function item(row: Record<string, unknown>): Item {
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

/** The command and sync adapters are replaceable for isolated acceptance tests. */
export function batchClient(
  transport = { run, pages },
  sync: (issue: number, head: string, refresh: () => void) => SyncResult = (issue, head, refresh) =>
    syncIssueBranch(
      primaryCheckout(),
      join(homedir(), '.codex', 'worktrees'),
      issue,
      head,
      refresh,
    ),
  readEvidence: (
    issue: number,
    head: string,
    refresh: () => void,
  ) => { head: string; base: string; patch: string; files: string[] } = (issue, head, refresh) =>
    reviewEvidence(primaryCheckout(), join(homedir(), '.codex', 'worktrees'), issue, head, refresh),
) {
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
    const latest = new Map<string, (typeof observed)[number]>();
    for (const check of observed) {
      const prior = latest.get(check.name);
      if (!prior || check.at >= prior.at) latest.set(check.name, check);
    }
    const checks = [...latest.values()].map(({ name, conclusion }) => ({ name, conclusion }));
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
      approval,
      status: technicalStatus(
        checks,
        string(row.mergeable),
        string(row.mergeStateStatus),
        string(row.reviewDecision ?? ''),
      ),
    };
  }
  function snapshot(limit: number) {
    const issues = transport
      .pages('gh', 'issues?state=open')
      .filter((row) => !row.pull_request)
      .map(item);
    const completed = new Set<number>();
    for (const issue of issues) {
      if (issue.labels.includes('release:pending')) completed.add(issue.number);
    }
    for (const id of new Set(
      issues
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
    const prs: BatchPull[] = transport.pages('gh', 'pulls?base=dev&state=open').map((row) => {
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
      const stale =
        !draft &&
        labels.includes('agent:merge-ready') &&
        (!reviewedHead(body, sha) || detail(number).status !== 'review');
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
    return plan(issues, prs, completed, Date.now(), limit);
  }

  const flow = [
    'agent:ready',
    'agent:pr-open',
    'agent:in-progress',
    'agent:review',
    'agent:queued',
    'agent:syncing',
    'agent:awaiting-approval',
    'agent:conflict',
    'agent:changes-requested',
    'agent:deferred',
    'agent:approved',
    'agent:merge-ready',
  ];
  function move(id: number, labels: string[], state: string, extra: string[] = []) {
    const pull = labels.includes('agent:batch') || extra.includes('agent:batch');
    const add = [state, ...extra].filter((label) => !labels.includes(label));
    const remove = labels.filter(
      (label) =>
        (flow.includes(label) && label !== state) ||
        (pull && label === 'human-approved' && state !== 'agent:merge-ready'),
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

  /**
   * Reconcile the delivery queue. Review completion only queues a pull
   * request; the deterministic head is the only one that may sync, await
   * approval or become merge-ready. Returns a portable record of the decision.
   */
  function promoteQueue(apply: boolean) {
    const paused = [
      'needs-human',
      'do-not-merge',
      'agent:blocked',
      'agent:deferred',
      'tracker',
      'release:pending',
    ];
    const revision = ['agent:changes-requested', 'agent:conflict'];
    const dependencyCache = new Map<number, boolean>();
    const dependencyDone = (body: string) =>
      dependencies(body).every((id) => {
        const cached = dependencyCache.get(id);
        if (cached !== undefined) return cached;
        let done = false;
        try {
          const dependency = api('issues/' + id);
          done =
            names(dependency.labels).includes('release:pending') ||
            (dependency.pull_request == null &&
              dependency.state === 'closed' &&
              dependency.state_reason === 'completed');
        } catch {
          done = false;
        }
        dependencyCache.set(id, done);
        return done;
      });

    const rows: QueuePull[] = [];
    for (const raw of transport.pages('gh', 'pulls?base=dev&state=open')) {
      const number = numberId(raw.number);
      const labels = names(raw.labels);
      if (!labels.includes('agent:batch')) continue;
      const headRow = record(raw.head);
      const branch = string(headRow.ref);
      const branchIssue = /^codex\/issue-(\d+)$/u.exec(branch);
      if (!branchIssue) continue;
      const issueNumber = numberId(Number(branchIssue[1]));
      const body = string(raw.body ?? '');
      const head = string(headRow.sha);
      const links = parseClosingIssueNumbers(body);
      if (links.length !== 1 || links[0] !== issueNumber) continue;
      let issue: Record<string, unknown>;
      try {
        issue = api('issues/' + issueNumber);
      } catch {
        continue;
      }
      if (issue.pull_request) continue;
      const issueLabels = names(issue.labels);
      const issueBody = string(issue.body ?? '');
      const priority = Number(/(?:^|\n)Priority: p([123])\b/iu.exec(issueBody)?.[1] ?? 3);
      const files = rest('pulls/' + number + '/files?per_page=100').flatMap((entry) => {
        const file = record(entry);
        const path = string(file.filename);
        return typeof file.previous_filename === 'string' ? [path, file.previous_filename] : [path];
      });
      const info = detail(number);
      const headRepo = record(raw.head).repo;
      const baseRepo = record(raw.base).repo;
      const draft =
        raw.auto_merge != null ||
        raw.draft !== false ||
        !headRepo ||
        !baseRepo ||
        record(headRepo).full_name !== record(baseRepo).full_name;
      const issueOpen = issue.state === 'open';
      const dependenciesDone = dependencyDone(issueBody);
      const eligible =
        issueOpen &&
        dependenciesDone &&
        !draft &&
        !labels.some((label) => [...paused, ...revision].includes(label)) &&
        !issueLabels.some((label) => paused.includes(label)) &&
        reviewedHead(body, head);
      rows.push({
        number,
        labels,
        head,
        body,
        branch,
        draft,
        issue: issueNumber,
        issueLabels,
        issueBody,
        priority,
        dependenciesDone,
        eligible,
        files,
        mergeState: info.mergeState,
        status: info.status,
        approval: info.approval,
        needsApproval: requiresHumanApproval({
          base: 'dev',
          body,
          files,
          labels,
          issueLabels,
          author: string(record(raw.user).login),
          title: string(raw.title),
          additions: 0,
          deletions: 0,
          head,
          branch,
        }),
      });
    }

    const demoted: number[] = [];
    const skipped: string[] = [];
    const set = (row: QueuePull, state: string) => {
      if (apply) move(row.number, row.labels, state);
    };
    const note = (row: QueuePull, state: string) => {
      if (!apply) return;
      const marker = '<!-- cospace-queue ' + state + ' ' + row.head + ' -->';
      const comments = rest('issues/' + row.number + '/comments?per_page=100');
      if (
        comments.some((entry) => {
          const comment = record(entry).body;
          return typeof comment === 'string' && comment.includes(marker);
        })
      )
        return;
      const reason =
        state === 'agent:syncing'
          ? 'the delivery head is behind dev and must be synchronized before review and approval'
          : 'this pull request is the delivery head (no unmet dependencies, priority p' +
            row.priority +
            ', first eligible by pull number)';
      gh(
        'pr',
        'comment',
        String(row.number),
        '--body',
        'Delivery queue: ' +
          reason +
          '. Only the delivery head may enter approval or merge-ready.\n\n' +
          marker,
      );
    };
    const result = (head: number | null, state: string) => ({
      head,
      state,
      demoted,
      skipped,
    });

    const rank = (row: QueuePull) => {
      const state = deliveryState(row.labels);
      return state === 'agent:merge-ready' ? 0 : state === 'agent:awaiting-approval' ? 1 : 2;
    };
    const heads = rows
      .filter((row) => isQueueHeadState(row.labels))
      .sort((a, b) => rank(a) - rank(b) || queueOrder(a, b));
    if (heads.length) {
      const winner = heads[0]!;
      for (const extra of heads.slice(1)) {
        set(extra, 'agent:queued');
        demoted.push(extra.number);
      }
      if (winner.eligible) {
        if (winner.mergeState === 'BEHIND') {
          if (deliveryState(winner.labels) !== 'agent:syncing') set(winner, 'agent:syncing');
          note(winner, 'agent:syncing');
          return result(winner.number, 'syncing');
        }
        const state = deliveryState(winner.labels);
        if (
          winner.status === 'conflict' ||
          winner.status === 'changes' ||
          winner.status === 'failed'
        ) {
          set(winner, winner.status === 'conflict' ? 'agent:conflict' : 'agent:changes-requested');
          demoted.push(winner.number);
        } else if (state === 'agent:syncing' && winner.status === 'review') {
          if (winner.needsApproval || winner.approval !== 'pass') {
            set(winner, 'agent:awaiting-approval');
            note(winner, 'agent:awaiting-approval');
            return result(winner.number, 'awaiting-approval');
          }
          set(winner, 'agent:merge-ready');
          note(winner, 'agent:merge-ready');
          return result(winner.number, 'merge-ready');
        } else {
          if (
            state === 'agent:awaiting-approval' &&
            !winner.needsApproval &&
            winner.approval === 'pass'
          ) {
            set(winner, 'agent:merge-ready');
            note(winner, 'agent:merge-ready');
            return result(winner.number, 'merge-ready');
          }
          const current = state === undefined ? 'queued' : state.slice(6);
          if (state === 'agent:awaiting-approval' || state === 'agent:merge-ready')
            note(winner, state);
          return result(winner.number, current);
        }
      } else {
        set(winner, 'agent:queued');
        demoted.push(winner.number);
      }
    }

    const candidates = rows
      .filter((row) => row.labels.includes('agent:queued') && row.eligible)
      .sort(queueOrder);
    for (const row of candidates) {
      if (row.mergeState === 'BEHIND') {
        set(row, 'agent:syncing');
        note(row, 'agent:syncing');
        return result(row.number, 'syncing');
      }
      if (row.status !== 'review') {
        if (row.status === 'changes' || row.status === 'failed')
          set(row, 'agent:changes-requested');
        if (row.status === 'conflict') set(row, 'agent:conflict');
        skipped.push(row.number + ':' + row.status);
        continue;
      }
      if (row.approval === 'fail') {
        skipped.push(row.number + ':approval');
        continue;
      }
      if (row.needsApproval || row.approval !== 'pass') {
        set(row, 'agent:awaiting-approval');
        note(row, 'agent:awaiting-approval');
        return result(row.number, 'awaiting-approval');
      }
      set(row, 'agent:merge-ready');
      note(row, 'agent:merge-ready');
      return result(row.number, 'merge-ready');
    }
    return result(null, 'idle');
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
    // Only a live batch can remove reviewed work. Keep stdout reserved for the plan.
    if (action === 'plan' && second === '--record') {
      if (args.length !== 3 || !first || !/^(?:[1-9]|[1-4][0-9]|50)$/u.test(first))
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
    if (action === 'report') return reports().command(args.slice(1));
    if (action === 'plan') {
      const planned = snapshot(Number(first ?? 3));
      return second === '--record' ? reports().start(planned) : planned;
    }
    if (action === 'queue') {
      if (first !== undefined && first !== '--dry-run') throw new Error('Invalid queue arguments');
      if (second !== undefined) throw new Error('Invalid queue arguments');
      return promoteQueue(first !== '--dry-run');
    }
    const id = numberId(Number(first));
    const issue = active(id);
    if (action === 'claim') {
      const task = snapshot(50).find((entry) => entry.issue === id);
      if (!task || task.pr) throw new Error('No claimable task');
      move(id, issue.labels, 'agent:in-progress');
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
      move(pr, labels, 'agent:review', ['agent:batch', ...risk]);
      move(id, issue.labels, 'agent:pr-open');
      return 'review';
    }
    if (!labels.includes('agent:batch')) throw new Error('Unmanaged PR');
    if (action === 'sync') {
      if (!labels.includes('agent:syncing')) throw new Error('Sync is only for the queue head');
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
        const fresh = api('pulls/' + pr);
        move(pr, names(fresh.labels), 'agent:review', [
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
            '. The previous review receipt and approval are invalid.\n\n' +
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
          'Delivery sync stopped: the head or dev changed during the merge. Re-evaluate the queue before retrying. No push was made.\n\n' +
            '<!-- cospace-sync ' +
            head +
            ' ' +
            head +
            ' race -->',
        );
      }
      return result;
    }
    if (action === 'evidence') {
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
    if (action === 'defer' || action === 'repair') {
      const state =
        action === 'defer' ? 'agent:deferred' : repairState(args[5] ?? 'changes', Number(round));
      move(pr, labels, state);
      if (state === 'agent:deferred') move(id, issue.labels, state);
      return state;
    }
    const checks = detail(pr);
    if (checks.head !== head) throw new Error('Head moved during review');
    if (action === 'status') return checks.status;
    if (action === 'advance') {
      if (checks.status === 'wait' || checks.status === 'review') return checks.status;
      if (checks.status === 'conflict' && checks.mergeState === 'BEHIND') return 'behind';
      const state = repairState(checks.status, Number(round));
      move(pr, labels, state);
      if (state === 'agent:deferred') move(id, issue.labels, state);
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
    move(pr, names(fresh.labels), 'agent:queued');
    return 'queued';
  }
  return execute;
}
if (import.meta.main) {
  const args = process.argv.slice(2);
  try {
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
