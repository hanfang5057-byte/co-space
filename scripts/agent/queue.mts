import { agentRole, deliveryState, reviewedHead } from './pr-guard.mts';
import { parseClosingIssueNumbers } from './release-issues.mts';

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
    (agentRole(pr.author) !== 'cospace-issue-agent' && !pr.labels.includes('agent:batch')) ||
    pr.draft ||
    has(pr.labels, paused)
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
    has(issue.labels, [...paused, 'release:pending', 'tracker']) ||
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
    (agentRole(matches[0].author) === 'cospace-issue-agent' ||
      matches[0].labels.includes('agent:batch')) &&
    parseClosingIssueNumbers(matches[0].body).includes(issue.number) &&
    nextRole(matches[0])
  )
    return 'restore';
  return work || matches.length ? 'blocked' : 'retry';
}

/** A normalized open issue or PR used by the serial planner. */
export interface Item {
  number: number;
  labels: string[];
  body: string;
  updated: number;
  assigned: boolean;
}
export interface BatchPull extends Pull {
  head: string;
  stale: boolean;
}
const blocked = [...paused, 'release:pending', 'tracker'];
export function dependencies(body: string) {
  const lines = body.split(/\r?\n/u).filter((line) => /^\s*(?:- )?blocked by\b/iu.test(line));
  return lines.flatMap((line) => {
    const ids = [...line.matchAll(/#([1-9]\d*)/gu)].map((match) => Number(match[1]));
    return ids.length ? ids : [0];
  });
}
/** Select one item per issue, revisions first. A missing prerequisite never means released. */
export function plan(
  items: Item[],
  prs: BatchPull[],
  completed: Set<number>,
  now: number,
  limit: number,
) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 50)
    throw new Error('Expected a batch size of 1–50');
  const deferred = new Set(
    items
      .filter((item) => item.labels.includes('agent:deferred') && !dependencies(item.body).length)
      .map((item) => item.number),
  );
  const pending = items.flatMap((issue) => {
    const id = issue.number;
    if (
      has(issue.labels, blocked) ||
      issue.assigned ||
      dependencies(issue.body).some((dep) => !completed.has(dep))
    )
      return [];
    const linked = prs.filter(
      (pr) => pr.branch === issueBranch(id) || parseClosingIssueNumbers(pr.body).includes(id),
    );
    const pr = linked[0];
    const priority = Number(/(?:^|\n)Priority: p([123])\b/iu.exec(issue.body)?.[1] ?? 3);
    if (pr) {
      const interrupted =
        issue.labels.includes('agent:in-progress') && now - issue.updated >= 7200000;
      if (!has(issue.labels, ['agent:pr-open', 'agent:deferred', 'agent:in-progress'])) return [];
      if (pr.labels.includes('agent:deferred')) deferred.add(id);
      if (
        linked.length !== 1 ||
        pr.draft ||
        has(pr.labels, paused) ||
        pr.branch !== issueBranch(id) ||
        (!pr.labels.includes('agent:batch') && !interrupted) ||
        parseClosingIssueNumbers(pr.body).length !== 1 ||
        !parseClosingIssueNumbers(pr.body).includes(id)
      )
        return [];
      // A reviewed pull request waiting in the delivery queue is not ready for
      // another review pass. Only a stale receipt or a revision sends it back.
      if (deliveryState(pr.labels) && !pr.stale && !has(pr.labels, revision)) return [];
      return [
        {
          issue: id,
          pr: pr.number,
          head: pr.head,
          action: has(pr.labels, revision) || pr.stale ? 'repair' : 'review',
          priority,
        },
      ];
    }
    const resume = issue.labels.includes('agent:in-progress');
    if (resume && queueAction(issue, prs, now, false) === 'wait') return [];
    if (
      issue.labels.includes('agent:pr-open') ||
      (!resume && !has(issue.labels, ['agent:ready', 'agent:deferred']))
    )
      return [];
    return [{ issue: id, pr: 0, head: '', action: resume ? 'resume' : 'claim', priority }];
  });
  return pending
    .sort(
      (a, b) =>
        Number(deferred.has(a.issue)) - Number(deferred.has(b.issue)) ||
        Number(!a.pr) - Number(!b.pr) ||
        a.priority - b.priority ||
        a.issue - b.issue,
    )
    .slice(0, limit);
}

export const REQUIRED_CHECKS = [
  'Verify workspace (ubuntu-latest, Node 24)',
  'Verify Rust Companion (ubuntu-latest)',
  'Minimum Rust version (1.85)',
  'DSH on its declared Node floor',
] as const;
export const APPROVAL_CHECK = 'Check human approval';
export const CONTRACT_CHECK = 'Check agent PR contract';
/**
 * The contract check validates the review receipt at merge time, and the
 * approval workflow waits for a human. None of its checks may hold up
 * technical review.
 */
export const NON_TECHNICAL_CHECKS = [
  CONTRACT_CHECK,
  'Classify approval requirement',
  APPROVAL_CHECK,
] as const;

export interface CheckObservation {
  name: string;
  conclusion: string;
  at?: string;
}

/**
 * GitHub returns every run for a check name after metadata edits. Keep only the
 * newest observation so a superseded failure cannot block or fake a pass.
 */
export function latestChecks(checks: readonly CheckObservation[]) {
  const latest = new Map<string, CheckObservation>();
  for (const check of checks) {
    const prior = latest.get(check.name);
    if (!prior || (check.at ?? '') >= (prior.at ?? '')) latest.set(check.name, check);
  }
  return [...latest.values()];
}

export interface MergeBlocker {
  code: string;
  message: string;
}
export interface MergeSnapshot {
  number: number;
  state: string;
  merged: boolean;
  draft: boolean;
  base: string;
  sameRepo: boolean;
  head: string;
  body: string;
  labels: string[];
  issueLabels: string[];
  mergeable: string;
  mergeState: string;
  reviewDecision: string;
  checks: CheckObservation[];
  unresolvedDiscussions: number;
}

/**
 * The single answer to "may a human merge this now?". Any condition we cannot
 * prove is a blocker, including an unknown merge state, a stale receipt, a
 * superseded check, an unresolved discussion or a blocking label.
 */
export function mergeReadiness(
  snapshot: MergeSnapshot,
  nativeAdmission?: boolean,
): {
  ready: boolean;
  blockers: MergeBlocker[];
} {
  const blockers: MergeBlocker[] = [];
  const add = (code: string, message: string) => blockers.push({ code, message });
  if (snapshot.state !== 'OPEN')
    add(
      snapshot.merged ? 'merged' : 'closed',
      snapshot.merged
        ? 'The pull request is already merged.'
        : 'The pull request is closed without merging.',
    );
  if (snapshot.draft) add('draft', 'The pull request is a draft.');
  if (snapshot.base !== 'dev') add('base', 'The target branch is not dev.');
  if (!snapshot.sameRepo) add('cross-repo', 'The pull request is from another repository.');
  const blockedLabels = [
    ...[...snapshot.labels, ...snapshot.issueLabels].filter((label) =>
      [
        'needs-human',
        'do-not-merge',
        'agent:blocked',
        'agent:conflict',
        'agent:changes-requested',
        'agent:deferred',
        'release:pending',
      ].includes(label),
    ),
  ];
  if (blockedLabels.length)
    add('label', 'Blocking labels: ' + [...new Set(blockedLabels)].join(', ') + '.');
  if (snapshot.mergeState === 'BEHIND') add('behind', 'The branch is behind dev and needs a sync.');
  else if (snapshot.mergeState === 'DIRTY' || snapshot.mergeable === 'CONFLICTING')
    add('conflict', 'The pull request has a merge conflict.');
  else if (snapshot.mergeState === 'UNKNOWN' || snapshot.mergeable === 'UNKNOWN')
    add('unknown', 'GitHub has not determined mergeability yet.');
  else if (snapshot.mergeable !== 'MERGEABLE')
    add('unknown', 'GitHub does not report the pull request as mergeable.');
  if (
    !['BEHIND', 'DIRTY', 'UNKNOWN'].includes(snapshot.mergeState) &&
    snapshot.mergeState !== 'CLEAN'
  )
    add('blocked', 'GitHub reports merge state ' + snapshot.mergeState + '.');
  if (!reviewedHead(snapshot.body, snapshot.head))
    add('review', 'The current head has no valid batch review receipt.');
  if (snapshot.reviewDecision === 'CHANGES_REQUESTED')
    add('changes', 'A reviewer requested changes.');
  else if (snapshot.reviewDecision === 'REVIEW_REQUIRED')
    add('review-required', 'A required human review is still missing.');
  if (!(
    nativeAdmission ??
    (snapshot.labels.includes('agent:awaiting-approval') ||
      snapshot.labels.includes('agent:merge-ready'))
  ))
    add('queue', 'The pull request is not the delivery head; wait for the queue.');
  const checks = latestChecks(snapshot.checks);
  for (const name of REQUIRED_CHECKS) {
    const check = checks.find((entry) => entry.name === name);
    if (!check || check.conclusion !== 'SUCCESS')
      add(
        'checks',
        'Required check is not passing: ' + name + ' (' + (check?.conclusion ?? 'missing') + ').',
      );
  }
  const contract = checks.find((entry) => entry.name === CONTRACT_CHECK);
  if (!contract || contract.conclusion !== 'SUCCESS')
    add('contract', 'The agent PR contract check is not passing.');
  const approval = checks.find((entry) => entry.name === APPROVAL_CHECK);
  if (!approval || approval.conclusion !== 'SUCCESS')
    add(
      'approval',
      'Human approval is not granted for the current head (' +
        (approval?.conclusion ?? 'missing') +
        ').',
    );
  if (snapshot.unresolvedDiscussions > 0)
    add('discussion', snapshot.unresolvedDiscussions + ' review discussion(s) remain unresolved.');
  return { ready: blockers.length === 0, blockers };
}
export type TechnicalState = 'conflict' | 'changes' | 'failed' | 'wait' | 'review';
/** Technical review ignores the merge-time contract and human approval checks. */
export function technicalStatus(
  checks: { name: string; conclusion: string }[],
  mergeable: string,
  state: string,
  review: string,
): TechnicalState {
  if (mergeable === 'CONFLICTING' || state === 'BEHIND' || state === 'DIRTY') return 'conflict';
  if (review === 'CHANGES_REQUESTED') return 'changes';
  const relevant = checks.filter(
    (check) => !(NON_TECHNICAL_CHECKS as readonly string[]).includes(check.name),
  );
  if (
    relevant.some((check) =>
      ['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(
        check.conclusion,
      ),
    )
  )
    return 'failed';
  if (
    mergeable !== 'MERGEABLE' ||
    state === 'UNKNOWN' ||
    !REQUIRED_CHECKS.every((name) =>
      relevant.some((check) => check.name === name && check.conclusion === 'SUCCESS'),
    ) ||
    relevant.some((check) => !['SUCCESS', 'NEUTRAL', 'SKIPPED'].includes(check.conclusion))
  )
    return 'wait';
  return 'review';
}

/** At most two repair cycles in one manually started batch. */
export function repairState(reason: string, attempt: number) {
  if (!Number.isInteger(attempt) || attempt < 0) throw new Error('Invalid repair count');
  return attempt >= 2
    ? 'agent:deferred'
    : reason === 'conflict'
      ? 'agent:conflict'
      : 'agent:changes-requested';
}

/** Deterministic delivery order: priority first, then the stable pull number. */
export function queueOrder(
  a: { number: number; priority: number },
  b: { number: number; priority: number },
) {
  return a.priority - b.priority || a.number - b.number;
}

/** The first eligible queued pull request, independent of input order. */
export function selectQueueHead<T extends { number: number; priority: number; eligible: boolean }>(
  rows: readonly T[],
): T | undefined {
  return [...rows].filter((row) => row.eligible).sort(queueOrder)[0];
}

/** Canonical branch shared by planning and local worktree management. */
export function issueBranch(id: number) {
  if (!Number.isSafeInteger(id) || id < 1) throw new Error('invalid-issue');
  return 'codex/issue-' + id;
}
