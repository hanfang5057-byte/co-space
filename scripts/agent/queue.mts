import { existsSync } from 'node:fs';
import { agentRole } from './pr-guard.mts';
import { parseClosingIssueNumbers } from './release-issues.mts';
import { names, numberId, pages, record, run, string } from './github.mts';

interface Pull {
  number: number;
  author: string;
  labels: string[];
  draft: boolean;
  body: string;
  branch: string;
}
interface Claim {
  number: number;
  labels: string[];
  updated: number;
  assigned: boolean;
}
const paused = ['needs-human', 'do-not-merge', 'agent:blocked'];
const revision = ['agent:changes-requested', 'agent:conflict'];
function has(labels: string[], states: string[]) {
  return labels.some((label) => states.includes(label));
}

/** Revision takes precedence over stale review and approval labels. */
export function nextRole(pr: Pull) {
  if (
    agentRole(pr.author) !== 'cospace-issue-agent' ||
    pr.draft ||
    has(pr.labels, paused) ||
    (pr.labels.includes('risk:high') && !pr.labels.includes('human-approved'))
  )
    return;
  if (has(pr.labels, revision)) return 'issue';
  if (pr.labels.includes('agent:review')) return 'reviewer';
}

/** Never discard an abandoned worktree or automatically retry ambiguous work. */
export function queueAction(issue: Claim, prs: Pull[], now: number, work: boolean) {
  if (
    !issue.labels.includes('agent:in-progress') ||
    issue.assigned ||
    has(issue.labels, [...paused, 'release:pending', 'risk:high', 'tracker']) ||
    now - issue.updated < 7200000
  )
    return 'wait';
  const matches = prs.filter(
    (pr) =>
      parseClosingIssueNumbers(pr.body).includes(issue.number) ||
      pr.branch.startsWith('agent/issue-' + issue.number + '-'),
  );
  if (
    matches.length === 1 &&
    matches[0] &&
    agentRole(matches[0].author) === 'cospace-issue-agent' &&
    parseClosingIssueNumbers(matches[0].body).includes(issue.number) &&
    nextRole(matches[0])
  )
    return 'restore';
  return work || matches.length ? 'blocked' : 'retry';
}

if (import.meta.main) {
  const role = process.argv[2];
  if (role !== 'issue' && role !== 'reviewer') throw new Error('Expected issue or reviewer');
  const gh = role + '-gh';
  const prs = pages(gh, 'pulls?state=open&base=dev&sort=created&direction=asc').map((row) => {
    if (typeof row.draft !== 'boolean') throw new Error('Missing draft status');
    return {
      number: numberId(row.number),
      author: string(record(row.user).login),
      labels: names(row.labels),
      draft: row.draft,
      body: string(row.body ?? ''),
      branch: string(record(row.head).ref),
    };
  });
  const candidate = prs.find((pr) => nextRole(pr) === role);
  if (candidate) console.log('PR', candidate.number);
  else if (role === 'issue') {
    let result = 'NONE';
    for (const row of pages(
      gh,
      'issues?state=open&labels=agent%3Ain-progress&sort=updated&direction=asc',
    )) {
      if (row.pull_request) continue;
      const id = numberId(row.number);
      const updated = Date.parse(string(row.updated_at));
      if (!Number.isFinite(updated) || !Array.isArray(row.assignees))
        throw new Error('Invalid claim');
      const issue = {
        number: id,
        updated,
        assigned: row.assignees.length > 0,
        labels: names(row.labels),
      };
      if (queueAction(issue, prs, Date.now(), false) === 'wait') continue;
      const work =
        existsSync('.worktrees/issue-' + id) ||
        Boolean(
          run('issue-git', [
            'branch',
            '--list',
            '--all',
            'agent/issue-' + id + '-*',
            'remotes/origin/agent/issue-' + id + '-*',
          ]),
        );
      const action = queueAction(issue, prs, Date.now(), work);
      if (action === 'wait') continue;
      result = action + ' ' + id;
      if (process.argv[3] === '--apply') {
        const current = record(JSON.parse(run(gh, ['api', 'repos/{owner}/{repo}/issues/' + id])));
        if (
          current.updated_at !== row.updated_at ||
          current.state !== 'open' ||
          !names(current.labels).includes('agent:in-progress')
        )
          throw new Error('Claim changed');
        run(gh, [
          'issue',
          'edit',
          String(id),
          '--remove-label',
          action === 'retry' ? 'agent:in-progress' : 'agent:in-progress,agent:ready',
          '--add-label',
          action === 'restore'
            ? 'agent:pr-open'
            : action === 'retry'
              ? 'agent:ready'
              : 'agent:blocked,needs-human',
        ]);
        if (action === 'blocked')
          run(gh, [
            'issue',
            'comment',
            String(id),
            '--body',
            'Expired claim with existing work or ambiguous PR. Inspect before resuming. No branch or worktree was removed.',
          ]);
      }
      break;
    }
    console.log(result);
  } else console.log('NONE');
}
