import { createHash } from 'node:crypto';
import { record, string, numberId } from './github.mts';
import { REQUIRED_CHECKS } from './queue.mts';
import type { EvidenceAssessment } from './evidence.mts';

/** Facts read from GitHub for one same-repository PR against dev. */
export interface Observation {
  issue?: number;
  pr: number;
  head: string;
  base: string;
  candidate: string;
  risk: string;
  hold: boolean;
  dependencies: number[];
  verification?: boolean;
  ci: 'passed' | 'pending' | 'investigate' | 'infrastructure' | 'missing' | 'skipped';
  run: number;
  runAttempt?: number;
  reviewed?: boolean;
  approved: boolean;
  behind: boolean;
  conflict: boolean;
  /** Evidence from the development session bound to this PR, head and base. */
  evidence?: EvidenceAssessment;
  /** Maintainer review that requested changes, with its actionable comments. */
  changesRequested?: ReviewFeedback;
}
export interface ReviewFeedback {
  id: number;
  author: string;
  commitId: string;
  body: string;
  comments: string[];
}
const kinds = ['develop', 'verify', 'sync', 'audit', 'investigate', 'retry_ci', 'repair'] as const;
type Kind = (typeof kinds)[number];
export interface Task {
  issue?: number;
  pr: number;
  head: string;
  failures: number;
  id: string;
  kind: Kind;
  owner: string;
  attempt: number;
  until: number;
  heartbeat: number;
  result: string;
  evidence: string;
  feedback: string;
}
export function sha(value: unknown) {
  const text = string(value);
  if (!/^[a-f0-9]{40}$/u.test(text)) throw Error('Invalid SHA');
  return text;
}
function integer(value: unknown) {
  return value === 0 ? 0 : numberId(value);
}
export function readTask(value: unknown): Task {
  const row = record(value);
  const kind = kinds.find((k) => k === row.kind);
  if (!kind || !/^[a-f0-9]{64}$/u.test(string(row.id))) throw Error('Invalid task');
  return {
    pr: kind === 'develop' && row.pr === 0 ? 0 : numberId(row.pr),
    ...(kind === 'develop' || row.issue !== undefined ? { issue: numberId(row.issue) } : {}),
    head: sha(row.head),
    failures: integer(row.failures),
    id: string(row.id),
    kind,
    owner: string(row.owner),
    attempt: integer(row.attempt),
    until: integer(row.until),
    heartbeat: integer(row.heartbeat),
    result: string(row.result),
    evidence: string(row.evidence),
    feedback: row.feedback === undefined ? '' : string(row.feedback),
  };
}
/** Only the latest attempt of the trusted CI workflow contributes evidence. */
export function classifyJobs(jobs: Record<string, unknown>[]): Observation['ci'] {
  const results = REQUIRED_CHECKS.map((name) => {
    const matches = jobs.filter((j) => j.name === name);
    return matches.length === 1 ? matches[0]?.conclusion : undefined;
  });
  if (results.every((c) => c === 'success')) return 'passed';
  if (results.includes('failure')) return 'investigate';
  if (
    results.some((c) =>
      ['cancelled', 'timed_out', 'startup_failure', 'action_required'].includes(String(c)),
    )
  )
    return 'infrastructure';
  return 'pending';
}
/** Clients supply a fencing token (attempt) on every mutation. */
export function transact(
  task: Task,
  actor: string,
  action: string,
  attempt: number,
  now: number,
  evidence = '',
): Task {
  if (!actor || attempt !== task.attempt || task.result) throw Error('Stale task');
  const until = now + 15 * 60 * 1000;
  if (action === 'claim') {
    if (task.until > now) throw Error('Already leased');
    return { ...task, owner: actor, attempt: attempt + 1, until, heartbeat: 0 };
  }
  if (task.owner !== actor || task.until <= now) throw Error('Expired lease');
  if (action === 'heartbeat') return { ...task, heartbeat: now, until };
  if (action === 'release') return { ...task, owner: '', until: 0, heartbeat: 0 };
  if (
    !/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|issues|actions\/runs)\/\d+(?:#[-\w]+)?$/u.test(
      evidence,
    )
  )
    throw Error('Expected evidence link');
  if (action === 'infrastructure')
    return {
      ...task,
      evidence,
      owner: '',
      until: 0,
      heartbeat: 0,
      failures: task.failures + 1,
      result: task.failures >= 2 ? 'blocked' : '',
    };
  if (action === 'defect' && ['audit', 'verify', 'investigate'].includes(task.kind))
    return { ...task, result: 'defect', evidence };
  if (action !== 'complete') throw Error('Invalid action');
  return { ...task, result: 'complete', evidence };
}
export function fingerprint(o: Observation) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        2,
        o.issue,
        o.verification,
        o.pr,
        o.head,
        o.base,
        o.candidate,
        o.risk,
        o.dependencies,
        o.hold,
      ]),
    )
    .digest('hex');
}
export function evidenceFor(o: Observation): EvidenceAssessment {
  if (o.evidence) return o.evidence;
  return o.reviewed
    ? {
        state: 'legacy',
        source: 'legacy',
        head: o.head,
        base: o.base,
        problems: [],
        human: [],
      }
    : { state: 'missing', source: 'none', problems: ['Delivery evidence is missing'], human: [] };
}
export function verificationTaskId(o: Observation) {
  const key = [fingerprint(o), 'verify', 0];
  return createHash('sha256').update(JSON.stringify(key)).digest('hex');
}
export function verificationComplete(o: Observation, previous: Task[]) {
  const id = verificationTaskId(o);
  return previous.some((t) => t.id === id && t.kind === 'verify' && t.result === 'complete');
}
export function requiresHumanDecision(o: Observation) {
  return o.risk === 'protected' || o.risk === 'high' || evidenceFor(o).state === 'human_pending';
}
function feedbackText(feedback: ReviewFeedback) {
  const parts = [`Review #${feedback.id} by ${feedback.author} requested changes.`];
  if (feedback.body.trim()) parts.push(feedback.body.trim());
  for (const comment of feedback.comments) if (comment.trim()) parts.push(comment.trim());
  return parts.join('\n');
}
/** Recompute from current facts. Task results alone can never grant clearance. */
export function planDelivery(o: Observation, previous: Task[], now: number) {
  const revision = fingerprint(o);
  const detection = evidenceFor(o);
  const tasks: Task[] = [];
  function enqueue(kind: Kind, extra: unknown = 0, feedback = '') {
    const key = [
      revision,
      kind,
      kind === 'retry_ci' || kind === 'investigate' ? [o.run, o.runAttempt] : extra,
    ];
    const id = createHash('sha256').update(JSON.stringify(key)).digest('hex');
    const old = previous.find((t) => t.id === id && t.kind === kind);
    tasks.push(
      old ?? {
        ...(o.issue ? { issue: o.issue } : {}),
        pr: o.pr,
        head: o.head,
        failures: 0,
        id,
        kind,
        owner: '',
        attempt: 0,
        until: 0,
        heartbeat: 0,
        result: '',
        evidence: '',
        feedback,
      },
    );
  }
  function state(phase: string, reason: string, actor: string, blockers: string[] = []) {
    return { pr: o.pr, revision, phase, reason, actor, blockers, tasks, observation: o };
  }
  const defects = previous.filter(
    (t) => t.pr === o.pr && t.head === o.head && t.result === 'defect',
  );
  tasks.push(...defects);
  if (o.hold) return state('paused', 'manual_or_draft', 'maintainer');
  if (o.dependencies.length) return state('waiting_dependencies', 'dependency_open', 'coordinator');
  if (o.risk === 'unknown') return state('paused', 'missing_risk', 'maintainer');
  const requested = o.changesRequested;
  const currentFeedback = requested?.commitId === o.head ? requested : undefined;
  const repair = Boolean(o.conflict || defects.length || currentFeedback);
  if (repair) {
    enqueue(
      'repair',
      currentFeedback ? ['review', currentFeedback.id, currentFeedback.commitId] : 0,
      currentFeedback ? feedbackText(currentFeedback) : '',
    );
  } else {
    if (o.behind) enqueue('sync');
    const verified = verificationComplete(o, previous);
    if (!o.behind && o.verification && !verified && o.ci === 'passed') enqueue('verify');
    if (!o.behind && o.ci === 'investigate') enqueue('investigate');
    if (!o.behind && o.ci === 'infrastructure' && (o.runAttempt ?? 0) >= 3)
      return state('infrastructure_blocked', 'retry_exhausted', 'operator', [
        'Cancelled or interrupted CI retries are exhausted',
      ]);
    if (!o.behind && o.ci === 'infrastructure') enqueue('retry_ci');
  }
  if (!tasks.some((t) => t.kind === 'repair') && tasks.some((t) => t.result === 'defect'))
    enqueue('repair');
  if (tasks.some((t) => t.result === 'blocked'))
    return state('infrastructure_blocked', 'retry_exhausted', 'operator', [
      'Infrastructure retries are exhausted',
    ]);
  const task = tasks.find((t) => t.kind === 'repair') ?? tasks.find((t) => !t.result);
  if (task) {
    const reason = task.result
      ? 'waiting_for_evidence'
      : !task.owner
        ? 'worker_unavailable'
        : task.until <= now
          ? 'lease_expired'
          : task.heartbeat
            ? 'running'
            : 'claimed';
    const blockers = currentFeedback
      ? [feedbackText(currentFeedback)]
      : detection.problems.length
        ? [...detection.problems]
        : [task.kind === 'repair' ? 'Repair is required' : 'Waiting for ' + task.kind];
    return state(
      task.kind === 'repair'
        ? 'rework'
        : task.kind === 'sync'
          ? 'syncing'
          : task.kind === 'investigate'
            ? 'investigating'
            : 'verifying',
      reason,
      task.kind,
      blockers,
    );
  }
  if (o.behind || o.conflict || !o.candidate)
    return state('verifying', 'waiting_for_evidence', 'coordinator', [
      o.behind ? 'The branch is behind dev' : 'The pull request is not mergeable',
    ]);
  if (o.ci === 'pending')
    return state('verifying', 'ci_pending', 'coordinator', ['Required CI is still running']);
  if (o.ci === 'skipped')
    return state('verifying', 'required_check_skipped', 'coordinator', [
      'A required CI job was skipped or missing; it cannot count as passed',
    ]);
  if (o.ci !== 'passed')
    return state('verifying', 'required_check_missing', 'coordinator', [
      'Required CI result is not available',
    ]);
  const verified = verificationComplete(o, previous);
  if (o.verification && !verified)
    return state('verifying', 'verification_required', 'coordinator', [
      'Explicit host verification is still required',
    ]);
  if (
    detection.state === 'missing' ||
    detection.state === 'stale' ||
    detection.state === 'incomplete'
  ) {
    const actor = 'developer';
    return state(
      'awaiting_evidence',
      detection.state === 'missing'
        ? 'evidence_missing'
        : detection.state === 'stale'
          ? 'evidence_stale'
          : 'evidence_incomplete',
      actor,
      detection.problems,
    );
  }
  const human = detection.human.map((item) => `${item.owner}: ${item.missing}`);
  if (requested && requested.commitId !== o.head)
    return state('awaiting_decision', 're_review_required', 'maintainer', [
      `Review #${requested.id} requested changes on an earlier head; re-verify the new push and wait for maintainer re-review`,
      ...human,
    ]);
  if (detection.state === 'human_pending' && !o.approved)
    return state('awaiting_decision', 'human_acceptance', 'maintainer', human);
  if (requiresHumanDecision(o)) {
    if (!o.approved)
      return state('awaiting_decision', 'approval_required', 'maintainer', [
        'Maintainer approval is required for this candidate',
        ...human,
      ]);
    return state('eligible', 'check_readiness', 'maintainer', []);
  }
  if (!o.approved)
    return state('verifying', 'gate_pending', 'coordinator', [
      'Required status gates have not reported success',
      ...human,
    ]);
  return state('eligible', 'check_readiness', 'maintainer', []);
}
