import { dependencies, type Item, type plan } from './queue.mts';
import { createHash, randomUUID } from 'node:crypto';
import { writeFileSync, readFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

interface Reservation {
  write_scope: string[];
  exclusive_resources: string[];
}
function validPath(path: string) {
  return path
    .split('/')
    .every(
      (part) =>
        /^[a-z0-9_.@+-]+$/iu.test(part) && !['.', '..', '.git'].includes(part.toLowerCase()),
    );
}
function declaration(paths: unknown, resources: unknown): Reservation | undefined {
  if (
    !Array.isArray(paths) ||
    !paths.length ||
    !paths.every((p: unknown) => typeof p === 'string' && validPath(p.replace(/\/\*\*$/u, ''))) ||
    !Array.isArray(resources) ||
    !resources.every((r: unknown) => typeof r === 'string' && /^[a-z0-9][a-z0-9._-]*$/u.test(r))
  )
    return;
  return { write_scope: paths, exclusive_resources: resources };
}
/** Emit both fields together, preserving legacy serial intake. */
export function fields(paths: unknown, resources: unknown) {
  if (paths === undefined && resources === undefined) return [];
  if (!declaration(paths, resources)) throw new Error('Invalid reservation');
  return [
    'Write-Scope: ' + JSON.stringify(paths),
    'Exclusive-Resources: ' + JSON.stringify(resources),
  ];
}
export function parse(body: string) {
  const values = (name: string) => {
    const lines = body
      .split(/\r?\n/u)
      .filter((line) => line.trimStart().toLowerCase().startsWith(name));
    if (lines.length !== 1 || !lines[0]) return;
    return JSON.parse(lines[0].trimStart().slice(name.length)) as unknown;
  };
  try {
    return declaration(values('write-scope:'), values('exclusive-resources:'));
  } catch {
    return undefined;
  }
}
function root(path: string) {
  return path.replace(/\/\*\*$/u, '').toLowerCase() + '/';
}
/** Missing declarations require exclusive execution. */
export function conflict(a: Reservation | null, b: Reservation | null) {
  if (!a || !b) return 'unknown';
  if (a.exclusive_resources.some((r) => b.exclusive_resources.includes(r))) return 'resource';
  if (
    a.write_scope.some((x) =>
      b.write_scope.some((y) => root(x).startsWith(root(y)) || root(y).startsWith(root(x))),
    )
  )
    return 'path';
  return '';
}
/** Check the complete diff, including untracked names, before publishing. */
export function covered(body: string, files: string[]) {
  const scope = parse(body);
  return (
    !!scope &&
    files.length > 0 &&
    files.every(
      (file) =>
        validPath(file) &&
        scope.write_scope.some(
          (p) => p === file || (p.endsWith('/**') && file.startsWith(p.slice(0, -2))),
        ),
    )
  );
}
type Task = ReturnType<typeof plan>[number];
/** The coordinator reports total authorized executor capacity, including active workers. */
export function executorSlots(requested: string | undefined, env: NodeJS.ProcessEnv) {
  function count(value: string) {
    if (!/^[1-9]\d*$/u.test(value) || !Number.isSafeInteger(Number(value)))
      throw new Error('Expected a positive integer slot count');
    return Number(value);
  }
  const host = env.COSPACE_EXECUTOR_SLOTS;
  const cap = env.COSPACE_MAX_PARALLEL;
  const capacity = count(host ?? requested ?? '1');
  return Math.min(
    capacity,
    requested === undefined ? capacity : count(requested),
    cap === undefined ? capacity : count(cap),
  );
}

/** Preserve planner order and check each candidate against every reserved slot. */
export function preview(items: Item[], tasks: Task[], completed: Set<number>, slots: number) {
  if (!Number.isSafeInteger(slots) || slots < 1) throw new Error('Invalid slot count');
  const describe = (item: Item) => ({
    issue: item.number,
    waiting: dependencies(item.body).filter((id) => !completed.has(id)),
    reservation: parse(item.body) ?? null,
  });
  const pending = tasks.map((task) => {
    const item = items.find((row) => row.number === task.issue);
    if (!item) throw new Error('Missing candidate');
    return { ...task, ...describe(item) };
  });
  const groups = [];
  while (pending.length) {
    const first = pending.shift();
    if (!first) break;
    const skipped = [];
    const selected = [first];
    for (let i = 0; i < pending.length && selected.length < slots;) {
      const next = pending[i];
      if (!next) break;
      let reason = '';
      for (const member of selected) {
        reason = conflict(member.reservation, next.reservation);
        if (reason) break;
      }
      if (reason) {
        skipped.push({ issue: next.issue, reason });
        i++;
      } else {
        selected.push(next);
        pending.splice(i, 1);
      }
    }
    groups.push({
      tasks: selected,
      skipped,
      reason:
        slots === 1
          ? 'serial'
          : !first.reservation
            ? 'unknown'
            : selected.length === 1
              ? 'no compatible peer'
              : 'independent',
    });
  }
  return {
    groups,
    blocked: items
      .filter((row) =>
        row.labels.some((label) => ['agent:ready', 'agent:deferred'].includes(label)),
      )
      .map(describe)
      .filter((row) => row.waiting.length),
  };
}
/** One local owner across linked worktrees. A crash deliberately retains ownership. */
export function lease(directory: string, action: string, token?: string) {
  const path = join(directory, 'cospace-coordinator');
  if (action === 'begin') {
    const owner = randomUUID();
    writeFileSync(path, owner, { flag: 'wx', mode: 0o600 });
    return owner;
  }
  if (!token || token !== readFileSync(path, 'utf8')) throw new Error('Coordinator mismatch');
  if (action === 'end') unlinkSync(path);
  return true;
}

/** Bind a reservation to the reviewed issue text without persisting remote content. */
export function fingerprint(body: string) {
  return createHash('sha256').update(body).digest('hex');
}
