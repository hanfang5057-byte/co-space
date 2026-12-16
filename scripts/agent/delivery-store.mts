import { maintainer } from './delivery-authorization.mts';
import { execFileSync } from 'node:child_process';
import { record, string, numberId } from './github.mts';
import { readTask, sha, type Task } from './delivery.mts';

export const stateRef = 'refs/heads/cospace-delivery-state';
export interface Ledger {
  adopted?: boolean;
  adoption?: { run: number; actor: number };
  tasks: Task[];
  requests: string[];
}
export function decode(value: unknown): Ledger {
  const data = record(value);
  if (data.version !== 1 || !Array.isArray(data.tasks) || !Array.isArray(data.requests))
    throw Error('Invalid delivery state');
  const receipt = data.adoption === undefined ? undefined : record(data.adoption);
  const adoption =
    receipt && data.adopted === true && receipt.actor === maintainer.id
      ? { actor: maintainer.id, run: numberId(receipt.run) }
      : undefined;
  return {
    ...(adoption ? { adoption, adopted: true } : {}),
    tasks: data.tasks.map(readTask),
    requests: data.requests.map(string),
  };
}
/** The orphan state branch contains one data blob. Never check it out or force push. */
export function storage(cwd: string) {
  function git(args: string[], input?: string) {
    return execFileSync('git', args, {
      cwd,
      input,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'CoSpace delivery',
        GIT_AUTHOR_EMAIL: 'delivery@localhost',
        GIT_COMMITTER_NAME: 'CoSpace delivery',
        GIT_COMMITTER_EMAIL: 'delivery@localhost',
      },
    }).trim();
  }
  function load() {
    const remote = git(['ls-remote', '--refs', 'origin', stateRef]);
    if (!remote)
      return {
        parent: '',
        data: { tasks: [], requests: [], adopted: false } satisfies Ledger,
        raw: '',
      };
    const parent = sha(remote.split(/\s/u)[0]);
    git(['fetch', '--no-tags', '--no-write-fetch-head', 'origin', stateRef]);
    const raw = git(['show', parent + ':delivery.json']);
    return { parent, data: decode(JSON.parse(raw)), raw };
  }
  function save(before: ReturnType<typeof load>, data: Ledger, summary: unknown) {
    const raw = JSON.stringify({ version: 1, ...data, summary }, null, 2);
    if (raw === before.raw) return before.parent;
    const blob = git(['hash-object', '-w', '--stdin'], raw + '\n');
    const tree = git(['mktree'], '100644 blob ' + sha(blob) + '\tdelivery.json\n');
    const parent = before.parent ? ['-p', sha(before.parent)] : [];
    const commit = git(['commit-tree', sha(tree), ...parent, '-m', 'Reconcile dev delivery']);
    git(['push', 'origin', sha(commit) + ':' + stateRef]);
    return commit;
  }
  return { load, save };
}
