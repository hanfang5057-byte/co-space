/**
 * Move issue references from a merged dev PR to a release queue, then close
 * them after a promotion reaches main.
 *
 * Closing keywords on a PR that targets `dev` do not close issues, and a
 * promotion PR created by the release bot cannot be relied on to close them
 * either. `release:pending` is the explicit queue: dev merges add the label,
 * only PRs included in the verified dev snapshot may leave the queue.
 *
 * Usage:
 *   node scripts/agent/release-issues.mts mark --pr 117 --body-file pr.json
 *   node scripts/agent/release-issues.mts close --dev <dev-sha> --sha <main-merge-sha>
 */
import { readFileSync } from 'node:fs';
import { names, numberId, pages, record, run, string } from './github.mts';

const CLOSING = /(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)/giu;
const RELEASE_LABEL = 'release:pending';

/** Read issue numbers from closing keywords, ignoring fenced code examples. */
export function parseClosingIssueNumbers(body: string): number[] {
  const found = new Set<number>();
  let fenced = false;
  for (const line of body.split(/\r?\n/u)) {
    if (/^\s*```/u.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    for (const match of line.matchAll(CLOSING)) {
      const value = Number(match[1]);
      if (Number.isSafeInteger(value) && value > 0) found.add(value);
    }
  }
  return [...found].sort((left, right) => left - right);
}

/** Read `gh pr view --json body,state,baseRefName` output. */
export function readPullRequestBody(value: unknown): string | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const body = (value as { body?: unknown }).body;
  return typeof body === 'string' ? body : null;
}

const command = import.meta.main ? process.argv[2] : undefined;
const option = (name: string): string | undefined => {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : undefined;
};

const gh = (args: string[]) => run('gh', args);
const validSha = (value: string) => /^[a-f0-9]{40}$/u.test(value);

/** Resolve trusted queue comments, including those created before snapshot tracking. */
export function queuedPRs(comments: Record<string, unknown>[]) {
  const ids = new Set<number>();
  for (const comment of comments) {
    if (record(comment.user).login !== 'github-actions[bot]') continue;
    const match = /^Included in the next release after #([1-9]\d*) merged to dev\./u.exec(
      string(comment.body),
    );
    if (match) ids.add(numberId(Number(match[1])));
  }
  return [...ids];
}

if (command === 'mark') {
  const pr = option('pr');
  const bodyFile = option('body-file');
  if (!pr || !/^[1-9]\d*$/u.test(pr) || !bodyFile)
    throw new Error('usage: release-issues.mts mark --pr <number> --body-file <file>');
  const body = readPullRequestBody(JSON.parse(readFileSync(bodyFile, 'utf8')) as unknown);
  if (body === null) throw new Error('The PR payload has no body.');
  const issues = parseClosingIssueNumbers(body);
  let queued = 0;
  for (const issue of issues) {
    const data = record(JSON.parse(gh(['api', 'repos/{owner}/{repo}/issues/' + issue])));
    if (data.pull_request || data.state !== 'open' || names(data.labels).includes('tracker'))
      continue;
    if (!queuedPRs(pages('gh', 'issues/' + issue + '/comments')).includes(Number(pr)))
      gh([
        'issue',
        'comment',
        String(issue),
        '--body',
        `Included in the next release after #${pr} merged to dev. This issue closes after the promotion reaches main.`,
      ]);
    gh([
      'issue',
      'edit',
      String(issue),
      '--add-label',
      RELEASE_LABEL,
      '--remove-label',
      'agent:in-progress,agent:pr-open,agent:ready',
    ]);
    queued += 1;
  }
  console.log(`release-issues: queued ${queued} issue(s) for release`);
} else if (command === 'close') {
  const sha = option('sha') ?? '';
  const dev = option('dev') ?? '';
  if (!validSha(sha) || !validSha(dev)) throw new Error('Both promotion SHAs are required');
  const tree = (id: string) => run('git', ['rev-parse', id + '^{tree}']);
  if (tree(dev) !== tree(sha)) throw new Error('Snapshot tree mismatch');
  const dry = !process.argv.includes('--apply') || process.argv.includes('--dry-run');
  let count = 0;
  const rows = pages('gh', 'issues?state=open&labels=release%3Apending');
  for (const row of rows) {
    if (row.pull_request || names(row.labels).includes('tracker')) continue;
    const id = numberId(row.number);
    const prs = queuedPRs(pages('gh', 'issues/' + id + '/comments'));
    if (!prs.length) continue;
    const included = prs.every((pr) => {
      const data = record(JSON.parse(gh(['api', 'repos/{owner}/{repo}/pulls/' + pr])));
      if (data.merged !== true || record(data.base).ref !== 'dev') return false;
      const merge = string(data.merge_commit_sha);
      if (!validSha(merge)) throw new Error('Invalid merge SHA');
      // A later merge may not even exist in the checked-out history.
      const comparison = record(
        JSON.parse(
          gh(['api', 'repos/{owner}/{repo}/compare/' + merge + '...' + dev + '?per_page=1']),
        ),
      );
      return comparison.status === 'ahead' || comparison.status === 'identical';
    });
    if (!included) continue;
    const current = record(JSON.parse(gh(['api', 'repos/{owner}/{repo}/issues/' + id])));
    const labels = names(current.labels);
    if (
      current.updated_at !== row.updated_at ||
      current.state !== 'open' ||
      labels.some((label) =>
        ['tracker', 'needs-human', 'agent:blocked', 'do-not-merge'].includes(label),
      ) ||
      !labels.includes(RELEASE_LABEL)
    )
      continue;
    console.log('Included issue #' + id);
    if (!dry) {
      gh(['issue', 'close', String(id), '--comment', 'Released to main in ' + sha + '.']);
      gh(['issue', 'edit', String(id), '--remove-label', RELEASE_LABEL]);
    }
    count++;
  }
  console.log('release-issues: ' + count + ' eligible issue(s)');
} else if (command) {
  throw new Error(`unknown command: ${command}`);
}
