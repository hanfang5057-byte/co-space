import { readFileSync } from 'node:fs';
import { parseClosingIssueNumbers } from './release-issues.mts';

export const PROTECTED_PREFIXES = [
  '.agents/skills/',
  'packages/agent-contract/',
  'packages/skill-install/',
  'apps/agent-co-space/installer/',
  'apps/cospace-companion/src/update/',
  '.github/',
  'release/',
  'install/',
  'apps/cospace-companion/contract/',
  'apps/cospace-companion/skill/',
  'scripts/publish-',
  'scripts/check-',
  'scripts/verify-',
  'scripts/agent/',
  'scripts/lib/',
] as const;

export const PROTECTED_FILES = [
  'test/agent-batch.test.ts',
  'apps/cospace-companion/tests/contract.rs',
  'test/dsh-route-auth.test.ts',
  'packages/host-api/src/index.ts',
  'packages/transport-http/http-handler.ts',
  'adapters/dsh/index.ts',
  'test/agent-queue.test.ts',
  'test/agent-release-issues.test.ts',
  'adapters/dsh/server/local-space.ts',
  'adapters/dsh/server/user.ts',
  'docs/agent-automation.md',
  'docs/agent-prompts.md',
  'scripts/sync-install-commands.mts',
  'scripts/site-install-policy.mts',
  'scripts/companion-contract.mts',
  'scripts/sign-companion-update.mts',
  'apps/agent-co-space/native-host-config.ts',
  'apps/cospace-companion/src/install.rs',
  '.nvmrc',
  '.prettierrc.json',
  'AGENTS.md',
  'apps/cospace-companion/AGENTS.md',
  'docs/releasing.md',
  'eslint.config.mjs',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'packages/review-core/tsconfig.json',
  'scripts/e2e-companion.mts',
  'test/check-coverage.test.ts',
  'test/check-pr-scope.test.ts',
  'test/agent-pr-guard.test.ts',
  'test/architecture-dependencies.test.ts',
  'test/kernel-purity.test.ts',
] as const;

// gh GraphQL and REST expose different login formats for the same App.
export function agentRole(login: string) {
  const match =
    /^(?:app\/(cospace-issue-agent|cospace-reviewer-agent)|(cospace-issue-agent|cospace-reviewer-agent)\[bot\])$/iu.exec(
      login,
    );
  return (match?.[1] ?? match?.[2])?.toLowerCase();
}

const maintainer = 'hanfang5057-byte';

interface PullRequestReview {
  author: string;
  commit: string;
  state: string;
}

export interface PullRequestGuardInput {
  branch?: string;
  base: string;
  body: string;
  files: readonly string[];
  labels: readonly string[];
  /** Labels of the linked issue, used by the separate approval gate. */
  issueLabels?: readonly string[];
  author: string;
  title: string;
  additions: number;
  deletions: number;
  head: string;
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
  return (
    PROTECTED_FILES.some((protectedFile) => protectedFile === normalized) ||
    PROTECTED_PREFIXES.some((prefix) => normalized.startsWith(prefix)) ||
    /^scripts\/[^/]*release[^/]*$/u.test(normalized)
  );
}

export function reviewedHead(body: string, head: string) {
  return (
    /^[a-f0-9]{40}$/u.test(head) &&
    body.trimEnd().endsWith('\n<!-- cospace-reviewed ' + head + ' -->')
  );
}

/** Batch PRs use the reviewed `codex/issue-*` branch shape and a review receipt. */
function isBatchPullRequest(input: PullRequestGuardInput) {
  return (
    input.branch?.startsWith('codex/issue-') === true ||
    input.labels.some((label) =>
      ['agent:batch', 'agent:merge-ready', 'agent:deferred'].includes(label),
    ) ||
    input.body.includes('<!-- cospace-reviewed ')
  );
}

/** A GitHub App author or a batch-shaped branch belongs to the Agent workflow. */
export function isAgentPullRequest(input: PullRequestGuardInput) {
  return Boolean(agentRole(input.author)) || isBatchPullRequest(input);
}

/**
 * Protected paths and `risk:high` pull requests need an explicit maintainer
 * approval. The approval gate is a separate required check, never a contract
 * error: waiting for a human must not look like a rule violation.
 */
export function requiresHumanApproval(input: PullRequestGuardInput) {
  return (
    input.files.some(isProtectedPath) ||
    hasLabel(input.labels, 'risk:high') ||
    hasLabel(input.issueLabels ?? [], 'risk:high')
  );
}

/**
 * Validate the mechanical PR contract. This function must stay technical: it
 * never waits for or encodes a human approval decision.
 */
export function evaluatePullRequest(input: PullRequestGuardInput): PullRequestGuardResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const app = Boolean(agentRole(input.author));
  const batch = isBatchPullRequest(input);
  const agentPullRequest = app || batch;
  if (batch) {
    const ids = parseClosingIssueNumbers(input.body);
    if (
      ids.length !== 1 ||
      input.branch !== 'codex/issue-' + ids[0] ||
      !input.body.split(/\r?\n/u).includes('Closes #' + ids[0])
    )
      errors.push('Expected one matching issue and batch branch.');
    if (
      !input.labels.includes('agent:merge-ready') ||
      input.labels.some((label) => ['agent:review', 'agent:deferred'].includes(label)) ||
      !reviewedHead(input.body, input.head)
    )
      errors.push('Batch review must pass on the current head before human merge.');
  }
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
    warnings.push(
      requiresHumanApproval(input)
        ? `${message} The separate human approval check must pass before merge.`
        : message,
    );
  } else if (requiresHumanApproval(input)) {
    warnings.push('risk:high PRs need the separate human approval check before merge.');
  }

  if (hasLabel(input.labels, 'needs-human'))
    errors.push('The needs-human label blocks merge until a maintainer removes it.');

  if (hasLabel(input.labels, 'do-not-merge')) errors.push('The do-not-merge label blocks merge.');

  const changedLines = input.additions + input.deletions;
  if (agentPullRequest && input.files.length > 60)
    warnings.push(`Large PR: ${input.files.length} files changed; consider splitting it.`);
  if (agentPullRequest && changedLines > 2500)
    warnings.push(`Large PR: ${changedLines} changed lines; consider splitting it.`);

  if (
    agentPullRequest &&
    input.labels.some((label) =>
      ['agent:changes-requested', 'agent:conflict', 'agent:blocked'].includes(label),
    )
  )
    errors.push('Resolve revision, conflict or blocked state before merging.');

  return { ok: errors.length === 0, errors, warnings };
}

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value))
    return value as Record<string, unknown>;
}

function readReviews(value: unknown): PullRequestReview[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item: unknown) => {
    const review = record(item);
    const author = record(review?.author)?.login;
    const commit = record(review?.commit)?.oid;
    const state = review?.state;
    return typeof author === 'string' && typeof commit === 'string' && typeof state === 'string'
      ? [{ author, commit, state }]
      : [];
  });
}

export function readGuardInput(value: unknown): PullRequestGuardInput | null {
  const raw = record(value);
  if (!raw || !Array.isArray(raw.files) || !Array.isArray(raw.labels)) return null;
  const files: string[] = [];
  for (const item of raw.files as unknown[]) {
    const file = record(item);
    if (typeof file?.path !== 'string' || !file.path) return null;
    files.push(file.path);
    if (typeof file.previousPath === 'string' && file.previousPath) files.push(file.previousPath);
  }
  const labels: string[] = [];
  for (const item of raw.labels as unknown[]) {
    const label = record(item);
    if (typeof label?.name !== 'string') return null;
    labels.push(label.name);
  }
  const issueLabels: string[] = [];
  if (raw.issueLabels !== undefined) {
    if (!Array.isArray(raw.issueLabels)) return null;
    for (const name of raw.issueLabels as unknown[]) {
      if (typeof name !== 'string') return null;
      issueLabels.push(name);
    }
  }
  const author = record(raw.author)?.login;
  if (
    typeof raw.baseRefName !== 'string' ||
    typeof raw.body !== 'string' ||
    typeof raw.title !== 'string' ||
    typeof author !== 'string' ||
    author.length === 0
  )
    return null;
  return {
    ...(typeof raw.headRefName === 'string' ? { branch: raw.headRefName } : {}),
    base: raw.baseRefName,
    body: raw.body,
    files,
    labels,
    issueLabels,
    author,
    title: raw.title,
    additions: typeof raw.additions === 'number' ? raw.additions : 0,
    deletions: typeof raw.deletions === 'number' ? raw.deletions : 0,
    head: typeof raw.headRefOid === 'string' ? raw.headRefOid : '',
  };
}

/** Keep the existing required check effective until a separate, verified cutover. */
export function legacyApprovalRequired(
  input: PullRequestGuardInput,
  reviews: readonly PullRequestReview[],
) {
  const app = Boolean(agentRole(input.author));
  const batch = isBatchPullRequest(input);
  const agentPullRequest = app || batch;
  const approvalLabel = hasLabel(input.labels, 'human-approved');
  const latestDecision = reviews.findLast(
    (review) =>
      review.author.toLowerCase() === maintainer &&
      ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state),
  );
  const currentApproval =
    latestDecision?.state === 'APPROVED' &&
    /^[a-f0-9]{40}$/u.test(input.head) &&
    latestDecision.commit === input.head;
  // A maintainer cannot approve their own PR. Their final label is only a
  // workflow signal, never a substitute for GitHub CODEOWNERS enforcement.
  const ownBatch = batch && !app && input.author.toLowerCase() === maintainer;
  const humanApproved = approvalLabel && (!agentPullRequest || currentApproval || ownBatch);
  return (
    !humanApproved &&
    (hasLabel(input.labels, 'risk:high') || (agentPullRequest && input.files.some(isProtectedPath)))
  );
}

const file = process.argv[2];
if (import.meta.main && file) {
  let input: PullRequestGuardInput | null = null;
  let reviews: PullRequestReview[] = [];
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf8'));
    input = readGuardInput(raw);
    reviews = readReviews(record(raw)?.reviews);
  } catch (error) {
    console.error(`agent-pr-guard: ${error instanceof Error ? error.message : 'invalid PR data'}`);
    process.exitCode = 2;
  }
  if (input) {
    const result = evaluatePullRequest(input);
    for (const warning of result.warnings) console.log(`warning: ${warning}`);
    for (const error of result.errors) console.error(`error: ${error}`);
    if (legacyApprovalRequired(input, reviews)) {
      console.error('error: Legacy human-approved gate is still required during rollout.');
      process.exitCode = 1;
    } else if (!result.ok) process.exitCode = 1;
    else console.log('agent-pr-guard: passed');
  } else {
    console.error('agent-pr-guard: invalid PR data');
    process.exitCode = 2;
  }
}
