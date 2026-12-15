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
function parse(body: string) {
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
function conflict(a: Reservation | undefined, b: Reservation | undefined) {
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
/** Greedily fill one spare slot without displacing the first eligible issue. */
export function preview(items: Item[], tasks: Task[], completed: Set<number>, slots: number) {
  if (slots !== 1 && slots !== 2) throw new Error('Expected one or two slots');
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
    let index = -1;
    if (slots === 2) {
      for (const [i, next] of pending.entries()) {
        const reason = conflict(first.reservation ?? undefined, next.reservation ?? undefined);
        if (!reason) {
          index = i;
          break;
        }
        skipped.push({ issue: next.issue, reason });
      }
    }
    groups.push({
      tasks: [first, ...(index < 0 ? [] : pending.splice(index, 1))],
      skipped,
      reason:
        slots === 1
          ? 'serial'
          : !first.reservation
            ? 'unknown'
            : index < 0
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
