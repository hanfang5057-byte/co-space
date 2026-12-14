import { execFileSync } from 'node:child_process';
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { numberId, record, string } from './github.mts';
import { reviewedHead } from './pr-guard.mts';
import { issueBranch } from './queue.mts';
import { parseClosingIssueNumbers } from './release-issues.mts';

function command(cwd: string, bin: string, ...args: string[]) {
  return execFileSync(bin, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function pulls(cwd: string, branch: string): unknown {
  const repo = 'hanfang5057-byte/co-space';
  const url = command(cwd, 'git', 'remote', 'get-url', 'origin')
    .trim()
    .replace(/\.git$/u, '');
  if (
    !['https://github.com/', 'git@github.com:', 'ssh://git@github.com/'].some(
      (prefix) => url === prefix + repo,
    )
  )
    throw new Error('wrong-origin');
  return JSON.parse(
    command(
      cwd,
      'gh',
      'pr',
      'list',
      '--repo',
      repo,
      '--head',
      branch,
      '--state',
      'all',
      '--json',
      'number,headRefName,headRefOid,baseRefName,isCrossRepository,body,state,mergeCommit',
    ),
  );
}
function requireSafe(ok: boolean, reason: string) {
  if (!ok) throw new Error(reason);
}
function inspectPull(data: unknown, issue: number, branch: string) {
  if (!Array.isArray(data) || data.length > 1) throw new Error('ambiguous-pr');
  if (!data.length) return;
  const pr = record(data[0]);
  const body = string(pr.body);
  const ids = parseClosingIssueNumbers(body);
  const head = string(pr.headRefOid);
  requireSafe(
    pr.headRefName === branch &&
      pr.baseRefName === 'dev' &&
      pr.isCrossRepository === false &&
      ids.length === 1 &&
      ids[0] === issue &&
      /^[0-9a-f]{40}$/u.test(head),
    'wrong-pr',
  );
  return {
    number: numberId(pr.number),
    state: pr.state,
    head,
    reviewed: reviewedHead(body, head),
    merge: pr.mergeCommit ? string(record(pr.mergeCommit).oid) : '',
  };
}

/** Run from the trusted primary checkout after fetching origin with pruning. */
export function worktree(
  cwd: string,
  root: string,
  issue: number,
  mode: 'ensure' | 'preview' | 'apply',
  lookup = pulls,
) {
  const branch = issueBranch(issue);
  const git = (...args: string[]) => command(cwd, 'git', ...args);
  const primary = realpathSync(cwd);
  const standard = join(resolve(root), 'issue-' + issue, basename(primary));
  const localRef = 'refs/heads/' + branch;
  const remoteRef = 'refs/remotes/origin/' + branch;
  const dev = 'refs/remotes/origin/dev';
  const trees = () =>
    git('worktree', 'list', '--porcelain', '-z')
      .split('\0\0')
      .filter(Boolean)
      .map((entry) => {
        const rows = entry.split('\0');
        return {
          path: rows[0]?.slice(9),
          ref: rows.find((row) => row.startsWith('branch '))?.slice(7),
          locked: rows.some((row) => /^(locked|prunable)\b/u.test(row)),
        };
      });
  const list = trees();
  // Earlier batches used the repository-local layout. Only accept its exact registered path.
  const legacy = join(primary, '.worktrees', 'issue-' + issue);
  const target =
    mode !== 'ensure' && list.some((t) => t.path === legacy && t.ref === localRef)
      ? legacy
      : standard;
  if (target === legacy)
    requireSafe(!lstatSync(standard, { throwIfNoEntry: false }), 'worktree-conflict');
  requireSafe(list[0]?.path === primary && primary !== target, 'not-primary');
  for (let dir = target; dirname(dir) !== dir; dir = dirname(dir)) {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    requireSafe(!stat || stat.isDirectory(), 'path-conflict');
  }
  const matches = list.filter((t) => t.ref === localRef || t.path === target);
  const tree = matches[0];
  requireSafe(
    matches.length <= 1 &&
      (!tree || (tree.path === target && tree.ref === localRef && !tree.locked)),
    'worktree-conflict',
  );
  requireSafe(
    Boolean(tree) === Boolean(lstatSync(target, { throwIfNoEntry: false })),
    'path-conflict',
  );
  function ref(name: string) {
    return git('for-each-ref', '--format=%(refname) %(objectname)', name)
      .split('\n')
      .find((line) => line.startsWith(name + ' '))
      ?.slice(name.length + 1);
  }
  const local = ref(localRef),
    remote = ref(remoteRef),
    base = ref(dev);
  if (!base) throw new Error('missing-dev');
  const pr = inspectPull(lookup(cwd, branch), issue, branch);
  if (local && remote && local !== remote) throw new Error('unpushed-or-diverged');
  if (pr && ((local && local !== pr.head) || (remote && remote !== pr.head)))
    throw new Error('head-mismatch');
  if (tree) {
    // Git status can silently omit edited paths carrying these index flags.
    requireSafe(
      git('-C', target, 'ls-files', '-v', '-z')
        .split('\0')
        .every((row) => !row || row.startsWith('H ')),
      'hidden-index-state',
    );
    requireSafe(git('-C', target, 'symbolic-ref', 'HEAD').trim() === localRef, 'branch-mismatch');
    requireSafe(
      Boolean(local) && git('-C', target, 'rev-parse', 'HEAD').trim() === local,
      'head-mismatch',
    );
    const status = git(
      '-C',
      target,
      'status',
      '--porcelain=v1',
      '-z',
      '--untracked-files=normal',
      '--ignore-submodules=none',
      ...(mode === 'ensure' ? [] : ['--ignored=matching']),
    );
    requireSafe(
      status
        .split('\0')
        .every((row) => !row || row === '!! node_modules/' || row === '!! adapters/dsh/client.js'),
      'dirty-worktree',
    );
  }
  const source = pr ? 'pr' : local ? 'local' : remote ? 'remote' : 'dev';
  const result = { branch, source, pr: pr?.number ?? null };
  if (mode === 'ensure') {
    requireSafe(!pr || (pr.state === 'OPEN' && Boolean(remote)), 'inactive-or-missing-remote');
    if (!tree) {
      if (local) git('worktree', 'add', target, branch);
      else git('worktree', 'add', '--no-track', '-b', branch, target, remote ?? base);
    }
    return {
      ...result,
      action: tree ? 'reused' : 'created',
      unpublished: Boolean(local && !remote && local !== base),
    };
  }
  if (!pr || pr.state !== 'MERGED' || !pr.reviewed || !local || !/^[a-f0-9]{40}$/u.test(pr.merge))
    throw new Error('unverified-merge');
  // Squash merges retain the merge commit in dev, not the original issue head.
  git('merge-base', '--is-ancestor', pr.merge, base);
  if (mode === 'preview') return { ...result, action: 'would-remove' };
  requireSafe(mode === 'apply' && ref(localRef) === pr.head, 'head-mismatch');
  if (tree) git('worktree', 'remove', target);
  requireSafe(!trees().some((t) => t.ref === localRef), 'branch-in-use');
  git('update-ref', '-d', localRef, pr.head);
  return { ...result, action: 'removed' };
}

/** Inspect only canonical local issue branches, including branches left after worktree removal. */
export function sweepMerged(cwd: string, root: string, apply: boolean, lookup = pulls) {
  const branches = command(
    cwd,
    'git',
    'for-each-ref',
    '--format=%(refname:short)',
    'refs/heads/codex/issue-*',
  ).split('\n');
  return branches
    .filter((branch) => /^codex\/issue-[1-9]\d*$/u.test(branch))
    .map((branch) => {
      try {
        return worktree(
          cwd,
          root,
          Number(branch.slice('codex/issue-'.length)),
          apply ? 'apply' : 'preview',
          lookup,
        );
      } catch (error) {
        const reason =
          error instanceof Error && /^[a-z-]+$/u.test(error.message)
            ? error.message
            : 'git-or-github-check-failed';
        return { branch, action: 'preserved', reason };
      }
    });
}

if (import.meta.main) {
  const [action, id, flag, ...extra] = process.argv.slice(2);
  try {
    if (action === 'sweep') {
      requireSafe(!flag && !extra.length && (id === undefined || id === '--apply'), 'usage');
      const cwd = process.cwd();
      if (id === '--apply') command(cwd, 'git', 'fetch', 'origin', '--prune');
      console.log(
        JSON.stringify(sweepMerged(cwd, join(homedir(), '.codex', 'worktrees'), id === '--apply')),
      );
    } else {
      requireSafe(
        !extra.length &&
          ((action === 'ensure' && !flag) ||
            (action === 'clean' && (flag === undefined || flag === '--apply'))),
        'usage',
      );
      console.log(
        JSON.stringify(
          worktree(
            process.cwd(),
            join(homedir(), '.codex', 'worktrees'),
            Number(id),
            action === 'ensure' ? 'ensure' : flag ? 'apply' : 'preview',
          ),
        ),
      );
    }
  } catch (e) {
    const reason =
      e instanceof Error && /^[a-z-]+$/u.test(e.message) ? e.message : 'git-or-github-check-failed';
    console.error(JSON.stringify({ action: 'preserved', reason }));
    process.exitCode = 1;
  }
}
