import { readFileSync } from 'node:fs';
import { parseClosingIssueNumbers } from './release-issues.mts';
import {
  agentRole,
  readGuardInput,
  requiresHumanApproval,
  type PullRequestGuardInput,
} from './pr-guard.mts';
import { assessEvidence } from './evidence.mts';

/**
 * The single issue a PR closes. The approval gate reads that issue's labels so
 * `risk:high` is part of the task, not only a PR label added after the gate ran.
 */
export function linkedIssueNumber(body: string): number | null {
  const ids = parseClosingIssueNumbers(body);
  return ids.length === 1 ? ids[0]! : null;
}

/** Approval is needed for protected/high-risk changes or when evidence leaves a human todo. */
export function approvalRequired(input: PullRequestGuardInput) {
  if (requiresHumanApproval(input)) return true;
  if (
    !/^[a-f0-9]{40}$/u.test(input.head) ||
    !input.baseSha ||
    !/^[a-f0-9]{40}$/u.test(input.baseSha)
  )
    return false;
  const evidence = assessEvidence(input.body, {
    ...(input.number ? { pr: input.number } : {}),
    head: input.head,
    base: input.baseSha,
  });
  return evidence.state === 'human_pending';
}

/** Bot-authored PRs use a native maintainer review instead of an environment approval. */
export function nativeReview(input: PullRequestGuardInput) {
  return Boolean(agentRole(input.author));
}

function read(path: string) {
  return readGuardInput(JSON.parse(readFileSync(path, 'utf8')) as unknown);
}

const mode = process.argv[2];
if (import.meta.main && mode) {
  try {
    if (mode === '--issue') {
      const file = process.argv[3];
      const input = file ? read(file) : null;
      if (!input) throw new Error('Invalid PR data');
      const ids = parseClosingIssueNumbers(input.body);
      if (ids.length > 1) throw new Error('Ambiguous linked issues');
      if (ids.length === 1) console.log(String(ids[0]));
    } else if (mode === '--native') {
      const file = process.argv[3];
      const input = file ? read(file) : null;
      if (!input) throw new Error('Invalid PR data');
      console.log(nativeReview(input) ? 'true' : 'false');
    } else {
      const input = read(mode);
      if (!input) throw new Error('Invalid PR data');
      console.log(approvalRequired(input) ? 'true' : 'false');
    }
  } catch (error) {
    console.error(`agent-approval: ${error instanceof Error ? error.message : 'invalid PR data'}`);
    process.exitCode = 2;
  }
}
