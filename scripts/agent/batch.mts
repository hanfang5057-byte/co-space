import { reports } from './report.mts';
import { readFileSync } from 'node:fs';
import { names, numberId, pages, record, run, string } from './github.mts';
import {
  dependencies,
  plan,
  technicalStatus,
  repairState,
  type Item,
  type BatchPull,
} from './queue.mts';
import { reviewedHead } from './pr-guard.mts';
import { parseClosingIssueNumbers } from './release-issues.mts';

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
/** The command adapter is replaceable for isolated acceptance tests. */
export function batchClient(transport = { run, pages }) {
  const gh = (...args: string[]) => transport.run('gh', args);
  const api = (route: string, ...args: string[]) =>
    record(JSON.parse(gh('api', 'repos/{owner}/{repo}/' + route, ...args)));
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
    const checks = row.statusCheckRollup.map((value: unknown) => {
      const check = record(value);
      return {
        name: string(check.name ?? check.context),
        conclusion: string(check.conclusion || check.state || 'PENDING'),
      };
    });
    return {
      head: string(row.headRefOid),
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
    move(pr, names(fresh.labels), 'agent:merge-ready');
    return 'awaiting-human-merge';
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
