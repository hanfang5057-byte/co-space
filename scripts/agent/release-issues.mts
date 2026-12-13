/**
 * Move issue references from a merged dev PR to a release queue, then close
 * them after a promotion reaches main.
 *
 * Closing keywords on a PR that targets `dev` do not close issues, and a
 * promotion PR created by the release bot cannot be relied on to close them
 * either. `release:pending` is the explicit queue: dev merges add the label,
 * a successful main promotion closes every open issue that carries it.
 *
 * Usage:
 *   node scripts/agent/release-issues.mts mark --pr 117 --body-file pr.json
 *   node scripts/agent/release-issues.mts close --sha <main-merge-sha>
 */
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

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

const command = process.argv[2];
const option = (name: string): string | undefined => {
  const index = process.argv.indexOf(`--${name}`);
  const value = index >= 0 ? process.argv[index + 1] : undefined;
  return value && !value.startsWith('--') ? value : undefined;
};

const gh = (args: string[]): string =>
  execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] }).trim();

if (command === 'mark') {
  const pr = option('pr');
  const bodyFile = option('body-file');
  if (!pr || !bodyFile)
    throw new Error('usage: release-issues.mts mark --pr <number> --body-file <file>');
  const body = readPullRequestBody(JSON.parse(readFileSync(bodyFile, 'utf8')) as unknown);
  if (body === null) throw new Error('The PR payload has no body.');
  const issues = parseClosingIssueNumbers(body);
  let queued = 0;
  for (const issue of issues) {
    const issueData = JSON.parse(gh(['issue', 'view', String(issue), '--json', 'labels'])) as {
      labels?: unknown;
    };
    const names = Array.isArray(issueData.labels)
      ? issueData.labels.flatMap((label) =>
          label !== null && typeof label === 'object' && typeof label.name === 'string'
            ? [label.name]
            : [],
        )
      : [];
    if (names.includes('tracker') || names.includes(RELEASE_LABEL)) continue;
    gh(['issue', 'edit', String(issue), '--add-label', RELEASE_LABEL]);
    gh([
      'issue',
      'comment',
      String(issue),
      '--body',
      `Included in the next release after #${pr} merged to dev. This issue closes after the promotion reaches main.`,
    ]);
    queued += 1;
  }
  console.log(`release-issues: queued ${queued} issue(s) for release`);
} else if (command === 'close') {
  const sha = option('sha') ?? 'main';
  const rows = JSON.parse(
    gh([
      'issue',
      'list',
      '--label',
      RELEASE_LABEL,
      '--state',
      'open',
      '--limit',
      '100',
      '--json',
      'number',
    ]),
  ) as unknown;
  const numbers = Array.isArray(rows)
    ? rows.flatMap((row) =>
        row !== null &&
        typeof row === 'object' &&
        typeof (row as { number?: unknown }).number === 'number'
          ? [(row as { number: number }).number]
          : [],
      )
    : [];
  for (const issue of numbers) {
    gh([
      'issue',
      'close',
      String(issue),
      '--comment',
      `Released to main in ${sha}. Implemented and verified through the dev PR queue.`,
    ]);
    gh(['issue', 'edit', String(issue), '--remove-label', RELEASE_LABEL]);
  }
  console.log(`release-issues: closed ${numbers.length} issue(s) for ${sha}`);
} else if (command) {
  throw new Error(`unknown command: ${command}`);
}
