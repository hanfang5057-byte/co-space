/**
 * CI guard for agent-authored pull requests.
 *
 * The reviewer agent is not allowed to merge changes to release, workflow,
 * installer or contract surfaces without a human approval label. The same
 * check also requires an issue reference and the `dev` base so an automated
 * branch cannot silently target `main`.
 *
 * Usage:
 *   gh pr view <number> --json files,labels,body,author,baseRefName,title > pr.json
 *   node scripts/agent/pr-guard.mts pr.json
 */
import { readFileSync } from 'node:fs';

/** Files and directories a human must approve before an agent PR can merge. */
export const PROTECTED_PATHS = [
  '.github/',
  'release/',
  'install/',
  'docs/releasing.md',
  'apps/cospace-companion/contract/',
  'apps/cospace-companion/skill/',
  'scripts/publish-',
  'scripts/agent/',
] as const;

/** Labels that mark a PR as produced by the issue-fixing agent. */
export const AGENT_PR_LABELS = ['agent:pr-open', 'agent:review'] as const;

export interface PullRequestGuardInput {
  base: string;
  body: string;
  files: readonly string[];
  labels: readonly string[];
  author: string;
  title: string;
  additions: number;
  deletions: number;
}

export interface PullRequestGuardResult {
  ok: boolean;
  errors: string[];
  warnings: string[];
}

const hasLabel = (labels: readonly string[], name: string): boolean => labels.includes(name);

const closingReference = /(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#\d+/iu;

export function isProtectedPath(file: string): boolean {
  const normalized = file.replaceAll('\\', '/').replace(/^\.\//, '');
  return PROTECTED_PATHS.some((pattern) =>
    pattern.endsWith('/')
      ? normalized.startsWith(pattern)
      : normalized === pattern || normalized.startsWith(pattern),
  );
}

/**
 * Decide whether an agent PR may proceed.
 *
 * A PR only counts as agent-authored when it carries one of the agent labels.
 * Human PRs are left to the normal review path; the guard only warns about
 * protected or high-risk changes there.
 */
export function evaluatePullRequest(input: PullRequestGuardInput): PullRequestGuardResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const agentPullRequest = AGENT_PR_LABELS.some((label) => hasLabel(input.labels, label));
  const humanApproved = hasLabel(input.labels, 'human-approved');
  const protectedFiles = input.files.filter(isProtectedPath);

  if (input.base !== 'dev') {
    if (agentPullRequest)
      errors.push(`Agent PRs must target dev, not ${input.base || 'an unknown base'}.`);
    else warnings.push(`This PR targets ${input.base || 'an unknown base'}, not dev.`);
  }

  if (agentPullRequest && !closingReference.test(input.body)) {
    errors.push('The PR body needs a closing reference to its issue, such as "Closes #123".');
  }

  if (protectedFiles.length > 0) {
    const message = `Protected paths changed: ${protectedFiles.join(', ')}.`;
    if (humanApproved) warnings.push(`${message} Human approval label is present.`);
    else if (agentPullRequest)
      errors.push(`${message} Add the human-approved label after human review.`);
    else warnings.push(message);
  }

  if (hasLabel(input.labels, 'risk:high') && !humanApproved)
    errors.push('A risk:high PR needs the human-approved label before merge.');

  if (hasLabel(input.labels, 'needs-human') && !humanApproved)
    errors.push('The needs-human label blocks automated merge until human-approved is added.');

  if (hasLabel(input.labels, 'do-not-merge')) errors.push('The do-not-merge label blocks merge.');

  const changedLines = input.additions + input.deletions;
  if (agentPullRequest && input.files.length > 60)
    warnings.push(`Large PR: ${input.files.length} files changed; consider splitting it.`);
  if (agentPullRequest && changedLines > 2500)
    warnings.push(`Large PR: ${changedLines} changed lines; consider splitting it.`);

  if (
    agentPullRequest &&
    hasLabel(input.labels, 'agent:changes-requested') &&
    !hasLabel(input.labels, 'agent:approved')
  )
    warnings.push(
      'The PR still carries agent:changes-requested; reviewer approval is not recorded.',
    );

  return { ok: errors.length === 0, errors, warnings };
}

interface GhPullRequestView {
  baseRefName?: unknown;
  body?: unknown;
  files?: unknown;
  labels?: unknown;
  author?: unknown;
  title?: unknown;
  additions?: unknown;
  deletions?: unknown;
}

/** Convert `gh pr view --json` output into the guard input. */
export function readGuardInput(value: unknown): PullRequestGuardInput | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const raw = value as GhPullRequestView;
  const files = Array.isArray(raw.files)
    ? raw.files.flatMap((file) => {
        if (file === null || typeof file !== 'object' || Array.isArray(file)) return [];
        const path = (file as { path?: unknown }).path;
        return typeof path === 'string' ? [path] : [];
      })
    : [];
  const labels = Array.isArray(raw.labels)
    ? raw.labels.flatMap((label) => {
        if (label === null || typeof label !== 'object' || Array.isArray(label)) return [];
        const name = (label as { name?: unknown }).name;
        return typeof name === 'string' ? [name] : [];
      })
    : [];
  const author =
    raw.author !== null && typeof raw.author === 'object' && !Array.isArray(raw.author)
      ? (raw.author as { login?: unknown }).login
      : undefined;
  if (
    typeof raw.baseRefName !== 'string' ||
    typeof raw.body !== 'string' ||
    typeof raw.title !== 'string' ||
    typeof author !== 'string'
  )
    return null;
  return {
    base: raw.baseRefName,
    body: raw.body,
    files,
    labels,
    author,
    title: raw.title,
    additions: typeof raw.additions === 'number' ? raw.additions : 0,
    deletions: typeof raw.deletions === 'number' ? raw.deletions : 0,
  };
}

const file = process.argv[2];
if (file) {
  let input: PullRequestGuardInput | null = null;
  try {
    input = readGuardInput(JSON.parse(readFileSync(file, 'utf8')) as unknown);
  } catch (error) {
    console.error(`agent-pr-guard: ${error instanceof Error ? error.message : 'invalid PR data'}`);
    process.exitCode = 2;
  }
  if (input) {
    const result = evaluatePullRequest(input);
    for (const warning of result.warnings) console.log(`warning: ${warning}`);
    for (const error of result.errors) console.error(`error: ${error}`);
    if (!result.ok) process.exitCode = 1;
    else console.log('agent-pr-guard: passed');
  } else {
    console.error('agent-pr-guard: unexpected gh pr view payload');
    process.exitCode = 2;
  }
}
