import { createHash } from 'node:crypto';
import { z } from 'zod';

export const checks = [
  'Verify workspace (ubuntu-latest, Node 24)',
  'Verify Rust Companion (ubuntu-latest)',
  'Minimum Rust version (1.85)',
  'DSH on its declared Node floor',
];
const sha = z.string().regex(/^[a-f0-9]{40}$/);
const id = z.int().positive();
const note = z.string().trim().min(1).max(2048);
export const snapshot = z.object({
  number: id,
  head: sha,
  base: sha,
  policy: note,
  risk: note,
  dependencies: z.array(id),
  open: z.boolean(),
  draft: z.boolean(),
  landed: z.boolean(),
});
type Snapshot = z.infer<typeof snapshot>;
const finding = z.object({ path: note, line: id, evidence: note, criteria: note });
const result = z.discriminatedUnion('result', [
  z.object({
    result: z.literal('pass'),
    sha,
    urls: z.array(z.url()).min(1),
    checks: z.array(z.object({ name: note, sha, result: note, url: z.url() })),
    resolved: z.array(note),
  }),
  z.object({ result: z.literal('infra') }),
  z.object({ result: z.literal('defect'), finding }),
]);
export const decision = z.discriminatedUnion('decision', [
  z.object({ decision: z.literal('reject'), finding, rationale: note }),
  z.object({ decision: z.enum(['approve', 'pause', 'resume']), rationale: note }),
]);
interface Task {
  id: string;
  kind: 'ci' | 'audit' | 'candidate' | 'repair';
  attempt: number;
  owner?: string;
  until: number;
  heartbeat?: number;
  done?: z.infer<typeof result>;
  failures: number;
}
interface Revision extends Snapshot {
  version: number;
  tasks: Task[];
  findings: (z.infer<typeof finding> & { id: string; resolved?: string })[];
  candidate?: { id: string; commit: string; tree: string; approved: boolean; paused: boolean };
  decisions: (z.infer<typeof decision> & { actor: string; candidate: string; at: number })[];
  accepted?: number;
  merged?: number;
  merging?: boolean;
  updated: number;
  blocked?: string;
}
export interface State {
  prs: Record<number, Revision>;
  base?: string;
  outbox: Record<string, string>;
  trees: Record<number, string>;
  history: Revision[];
}
export function empty(): State {
  return { prs: {}, outbox: {}, trees: {}, history: [] };
}
function hash(value: unknown) {
  return createHash('sha1').update(JSON.stringify(value)).digest('hex');
}
function enqueue(p: Revision, kind: Task['kind']) {
  p.tasks.push({ kind, id: hash([p.number, p.version, kind]), attempt: 0, until: 0, failures: 0 });
}
export function status(p: Revision, now: number) {
  function view(state: string, reason_code: string, next_actor: string, next_action: string) {
    return {
      state,
      reason_code,
      next_actor,
      next_action,
      updated: p.updated,
      head: p.head,
      base: p.base,
      policy: p.policy,
      number: p.number,
      version: p.version,
      candidate: p.candidate,
      risk: p.risk,
      findings: p.findings,
      tasks: p.tasks.map((t) => ({
        ...t,
        phase: t.done
          ? 'completed'
          : !t.owner
            ? 'pending'
            : t.until <= now
              ? 'expired'
              : t.heartbeat
                ? 'running'
                : 'claimed',
      })),
    };
  }
  if (p.merged || p.landed) return view('merged', 'landed', 'none', 'none');
  if (p.merging) return view('merging', 'read_back', 'simulator', 'confirm');
  if (!p.open) return view('closed', 'closed', 'none', 'none');
  if (p.draft || p.candidate?.paused) return view('paused', 'hold', 'maintainer', 'resume');
  if (p.blocked) return view('infrastructure_blocked', p.blocked, 'operator', 'investigate');
  const task = p.tasks.find((t) => !t.done);
  if (task) {
    const phase =
      task.kind === 'repair'
        ? 'rework'
        : task.kind === 'candidate'
          ? task.until > now
            ? 'candidate_testing'
            : 'ready_for_candidate'
          : 'verifying';
    return view(
      phase,
      !task.owner
        ? 'worker_unavailable'
        : task.until <= now
          ? 'lease_expired'
          : task.heartbeat
            ? 'running'
            : 'claimed',
      task.kind,
      task.until > now ? 'report' : 'claim',
    );
  }
  if (!p.candidate)
    return view('waiting_dependencies', 'dependency_open', 'coordinator', 'reconcile');
  if (!p.candidate.approved)
    return view(
      'awaiting_decision',
      'risk_review',
      'maintainer',
      '/candidates/' + p.candidate.id + '/decision',
    );
  return view('merge_ready', 'verified', 'simulator', 'merge');
}
function advance(s: State, p: Revision, now: number) {
  if (p.blocked || p.tasks.some((t) => !t.done) || !p.open || p.draft || p.landed || p.merged)
    return;
  p.accepted ??= now;
  if (p.dependencies.some((n) => !(s.prs[n]?.landed || s.prs[n]?.merged))) return;
  if (!p.candidate) {
    const tree = hash([p.base, p.head]);
    const commit = hash([tree, p.policy, p.number, p.version]);
    p.candidate = { id: commit, commit, tree, approved: false, paused: false };
    enqueue(p, 'candidate');
  } else if (p.risk === 'low') p.candidate.approved = true;
  else if (!p.candidate.approved)
    s.outbox[p.candidate.id] ??= '/candidates/' + p.candidate.id + '/decision';
}
export function reconcile(s: State, input: unknown, now: number) {
  const data = snapshot.parse(input);
  const old = s.prs[data.number];
  if (old?.merged || old?.landed) return;
  if (s.base !== data.base) {
    s.base = data.base;
    for (const p of Object.values(s.prs))
      if (!p.landed && !p.merged && p.base !== data.base)
        reset(s, { ...snapshot.parse(p), base: data.base }, now);
  }
  if (!old || hash(snapshot.parse(s.prs[data.number])) !== hash(data)) reset(s, data, now);
  for (const p of Object.values(s.prs)) advance(s, p, now);
}
function reset(s: State, data: Snapshot, now: number) {
  const old = s.prs[data.number];
  if (old) s.history.push(structuredClone(old));
  if (old?.candidate) delete s.outbox[old.candidate.id];
  const p: Revision = {
    ...data,
    updated: now,
    version: (old?.version ?? 0) + 1,
    tasks: [],
    decisions: old?.decisions ?? [],
    findings: old?.findings ?? [],
    ...(data.landed ? { merged: now, accepted: old?.accepted } : {}),
  };
  s.prs[p.number] = p;
  if (
    data.open &&
    !data.draft &&
    !data.landed &&
    old?.head === data.head &&
    old.tasks.some((t) => t.kind === 'repair')
  ) {
    enqueue(p, 'repair');
    return;
  }
  if (data.open && !data.draft && !data.landed) {
    enqueue(p, 'ci');
    enqueue(p, 'audit');
  }
}
export const claim = z.object({
  kind: z.enum(['ci', 'audit', 'candidate', 'repair']),
  number: id.optional(),
});
export const lease = z.object({ version: id, attempt: id });
export const report = lease.extend({ answer: result });
export function work(
  s: State,
  actor: string,
  now: number,
  request: unknown,
  taskId?: string,
  renew = false,
) {
  if (!taskId) {
    const q = claim.parse(request);
    for (const p of Object.values(s.prs)) {
      if (p.blocked || (q.number && p.number !== q.number)) continue;
      const t = p.tasks.find((t) => t.kind === q.kind && !t.done && t.until <= now);
      if (!t) continue;
      t.owner = actor;
      t.until = now + 30000;
      t.attempt++;
      delete t.heartbeat;
      p.updated = now;
      return {
        ...t,
        number: p.number,
        version: p.version,
        sha: t.kind === 'candidate' ? p.candidate?.commit : p.head,
        findings: p.findings,
      };
    }
    return null;
  }
  const expected = lease.parse(request);
  for (const p of Object.values(s.prs)) {
    const t = p.tasks.find((t) => t.id === taskId);
    if (
      !t ||
      t.done ||
      p.blocked ||
      t.owner !== actor ||
      t.until <= now ||
      expected.version !== p.version ||
      expected.attempt !== t.attempt
    )
      continue;
    p.updated = now;
    if (renew) {
      t.heartbeat = now;
      t.until = now + 30000;
      return { ...t };
    }
    const a = report.parse(request).answer;
    if (a.result === 'infra') {
      if (++t.failures >= 3) p.blocked = 'retry_exhausted';
      delete t.owner;
      t.until = 0;
      delete t.heartbeat;
    } else if (a.result === 'defect') {
      s.history.push(structuredClone(p));
      repair(p, a.finding);
    } else {
      if (t.kind === 'repair' || a.sha !== (t.kind === 'candidate' ? p.candidate?.commit : p.head))
        throw Error('stale');
      if (t.kind === 'audit') {
        for (const f of p.findings)
          if (!f.resolved) {
            if (!a.resolved.includes(f.id)) throw Error('unresolved');
            f.resolved = p.head;
          }
      } else if (
        !checks.every((name) => {
          const rows = a.checks.filter((c) => c.name === name && c.sha === a.sha);
          return rows.length === 1 && rows[0]?.result === 'SUCCESS';
        })
      )
        throw Error('checks');
      t.done = a;
      advance(s, p, now);
    }
    return status(p, now);
  }
  throw Error('lease');
}
function repair(p: Revision, f: z.infer<typeof finding>) {
  p.findings.push({ ...f, id: hash([p.head, p.version, f]) });
  delete p.accepted;
  p.version++;
  p.tasks = [];
  delete p.candidate;
  enqueue(p, 'repair');
}
export function decide(s: State, candidate: string, actor: string, input: unknown, now: number) {
  const p = Object.values(s.prs).find((row) => row.candidate?.id === candidate);
  const d = decision.parse(input);
  if (
    !p?.candidate ||
    p.merged ||
    p.candidate.approved ||
    !s.outbox[candidate] ||
    p.candidate.paused !== (d.decision === 'resume')
  )
    throw Error('candidate');
  p.updated = now;
  p.decisions.push({ ...d, actor, candidate, at: now });
  if (d.decision === 'reject') {
    s.history.push(structuredClone(p));
    repair(p, d.finding);
  } else {
    p.candidate.paused = d.decision === 'pause';
    p.candidate.approved = d.decision === 'approve';
  }
  if (['approve', 'reject'].includes(d.decision)) delete s.outbox[candidate];
  return status(p, now);
}
export function simulate(s: State, n: number, candidate: string, now: number, lost = false) {
  const p = s.prs[n];
  if (
    !p?.candidate ||
    p.candidate.id !== candidate ||
    p.base !== s.base ||
    status(p, now).state !== 'merge_ready' ||
    p.dependencies.some((i) => !(s.prs[i]?.merged || s.prs[i]?.landed))
  )
    throw Error('expired');
  const tree = p.candidate.tree;
  p.merging = true;
  const target = { base: p.candidate.commit, tree };
  const reply = lost ? undefined : target;
  s.trees[n] = target.tree;
  s.base = target.base;
  return confirm(s, n, now, reply);
}
export function confirm(s: State, n: number, now: number, reply?: { tree: string; base: string }) {
  const p = s.prs[n];
  if (!p?.merging || !p.candidate) throw Error('expired');
  const tree = p.candidate.tree;
  const candidate = p.candidate.id;
  const observed = reply ?? { base: s.base, tree: s.trees[n] };
  if (observed.tree !== tree || observed.base !== candidate) throw Error('unknown');
  delete p.merging;
  p.merged = now;
  p.updated = now;
  s.base = p.candidate.commit;
  for (const other of Object.values(s.prs))
    if (!other.merged && !other.landed)
      reconcile(s, { ...snapshot.parse(other), base: p.candidate.commit }, now);
  return status(p, now);
}
