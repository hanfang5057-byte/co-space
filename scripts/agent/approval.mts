import { readFileSync } from 'node:fs';
import { parseClosingIssueNumbers } from './release-issues.mts';
import {
  deliveryState,
  isBatchPullRequest,
  readGuardInput,
  requiresHumanApproval,
  type PullRequestGuardInput,
} from './pr-guard.mts';

/**
 * The single issue a PR closes. The approval gate reads that issue's labels so
 * `risk:high` is part of the task, not only a PR label added after the gate ran.
 */
export function linkedIssueNumber(body: string): number | null {
  const ids = parseClosingIssueNumbers(body);
  return ids.length === 1 ? ids[0]! : null;
}

/**
 * Queued work must not ask a maintainer for approval early. Only the delivery
 * head (`agent:awaiting-approval` or `agent:merge-ready`) may request it;
 * review, queued and syncing pull requests use the ordinary environment.
 * Human pull requests keep their approval requirement from the first run.
 */
export function approvalRequested(input: PullRequestGuardInput) {
  if (!isBatchPullRequest(input)) return true;
  const state = deliveryState(input.labels);
  return state === 'agent:awaiting-approval' || state === 'agent:merge-ready';
}

/** Approval is needed only for protected or high-risk work that is the head. */
export function approvalRequired(input: PullRequestGuardInput) {
  return requiresHumanApproval(input) && approvalRequested(input);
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
