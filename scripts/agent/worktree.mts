import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { recommend } from './impact.mts';
import { numberId, record, string } from './github.mts';
import { isProtectedPath, reviewedHead } from './pr-guard.mts';
import { issueBranch } from './queue.mts';
import { parseClosingIssueNumbers } from './release-issues.mts';
import { devIdentity } from './identity.mts';

function command(cwd: string, bin: string, ...args: string[]) {
  return execFileSync(bin, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function pulls(cwd: string, branch: string): unknown {
  const identity = devIdentity({ cwd });
  const raw = identity.gh(
    [
      'pr',
      'list',
      '--repo',
      identity.config.repository,
      '--head',
      branch,
      '--state',
      'all',
      '--json',
      'number,headRefName,headRefOid,baseRefName,isCrossRepository,body,state,mergeCommit',
    ],
    { cwd },
  );
  return JSON.parse(raw) as unknown;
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

/** Stable sha256 of the complete patch between two commits. */
function patchHash(cwd: string, base: string, head: string) {
  const diff = execFileSync(
    'git',
    [
      '-C',
      cwd,
      'diff',
      '--binary',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      base,
      head,
      '--',
    ],
    { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  return createHash('sha256').update(diff).digest('hex');
}

/** Files changed between two commits, independent of rename detection. */
function patchFiles(cwd: string, base: string, head: string) {
  return execFileSync(
    'git',
    ['-C', cwd, 'diff', '--name-only', '--no-renames', '-z', base, head, '--'],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
    .split('\0')
    .filter(Boolean)
    .sort();
}

/**
 * Decide how much of the previous review still applies after merging dev into
 * the delivery head. Documentation and test-only dev changes are safe to
 * re-check automatically; code changes need an incremental dependency review;
 * a changed patch, a sensitive path or unknown evidence needs a full pass.
 * The patch identity is necessary but never sufficient on its own.
 */
export function syncScope(prFiles: string[], devFiles: string[], patchChanged: boolean) {
  if (patchChanged) return 'full' as const;
  if ([...prFiles, ...devFiles].some(isProtectedPath)) return 'full' as const;
  if (recommend(prFiles).status === 'unknown' || recommend(devFiles).status === 'unknown')
    return 'full' as const;
  const code = devFiles.some(
    (file) => !/(?:\.mdx?$|^docs\/|^test\/|^tests\/|^LICENSE|^CHANGELOG)/u.test(file),
  );
  return code ? ('incremental' as const) : ('auto' as const);
}

export interface SyncResult {
  action: 'current' | 'synced' | 'conflict' | 'race';
  previousHead?: string;
  head?: string;
  base?: string;
  previousBase?: string;
  dev?: string;
  patch?: string;
  previousPatch?: string;
  scope?: 'auto' | 'incremental' | 'full';
  patchChanged?: boolean;
  files?: string[];
}

/**
 * Read the exact reviewed patch for a head from its issue worktree. The
 * caller records the base and fingerprint with the review conclusion so a
 * later sync can prove whether the patch changed.
 */
export function reviewEvidence(
  cwd: string,
  root: string,
  issue: number,
  expectedHead: string,
  refresh: () => void = () => {},
) {
  const branch = issueBranch(issue);
  const primary = realpathSync(cwd);
  const target = join(resolve(root), 'issue-' + issue, basename(primary));
  const localRef = 'refs/heads/' + branch;
  const remoteRef = 'refs/remotes/origin/' + branch;
  const git = (...args: string[]) => command(primary, 'git', ...args);
  const at = (...args: string[]) => command(target, 'git', ...args);
  requireSafe(
    lstatSync(target, { throwIfNoEntry: false })?.isDirectory() === true,
    'missing-worktree',
  );
  function ref(name: string) {
    return git('for-each-ref', '--format=%(refname) %(objectname)', name)
      .split('\n')
      .find((line) => line.startsWith(name + ' '))
      ?.slice(name.length + 1);
  }
  refresh();
  requireSafe(ref(remoteRef) === expectedHead, 'head-mismatch');
  const dev = ref('refs/remotes/origin/dev');
  if (!dev) throw new Error('missing-dev');
  requireSafe(at('symbolic-ref', 'HEAD').trim() === localRef, 'branch-mismatch');
  requireSafe(at('rev-parse', 'HEAD').trim() === expectedHead, 'head-mismatch');
  requireSafe(
    at('ls-files', '-v', '-z')
      .split('\0')
      .every((row) => !row || row.startsWith('H ')),
    'hidden-index-state',
  );
  const status = at(
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=normal',
    '--ignore-submodules=none',
    '--ignored=matching',
  );
  requireSafe(
    status
      .split('\0')
      .every((row) => !row || row === '!! node_modules/' || row === '!! adapters/dsh/client.js'),
    'dirty-worktree',
  );
  const base = at('merge-base', dev, expectedHead).trim();
  return {
    head: expectedHead,
    base,
    patch: patchHash(target, base, expectedHead),
    files: patchFiles(target, base, expectedHead),
  };
}

/**
 * Merge origin/dev into the leased issue worktree without rewriting
 * history, then push only when the head and dev are unchanged since the
 * decision. Call from the trusted primary checkout. A conflict aborts the
 * merge; a race preserves the prepared merge commit and pushes nothing.
 */
export function syncIssueBranch(
  cwd: string,
  root: string,
  issue: number,
  expectedHead: string,
  refresh: () => void = () => {},
  remote?: (cwd: string, args: string[]) => string,
): SyncResult {
  const branch = issueBranch(issue);
  const primary = realpathSync(cwd);
  const target = join(resolve(root), 'issue-' + issue, basename(primary));
  const localRef = 'refs/heads/' + branch;
  const remoteRef = 'refs/remotes/origin/' + branch;
  const devRef = 'refs/remotes/origin/dev';
  const git = (...args: string[]) => command(primary, 'git', ...args);
  const at = (...args: string[]) => command(target, 'git', ...args);
  requireSafe(
    lstatSync(target, { throwIfNoEntry: false })?.isDirectory() === true,
    'missing-worktree',
  );
  const trees = git('worktree', 'list', '--porcelain', '-z')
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
  requireSafe(trees[0]?.path === primary && primary !== target, 'not-primary');
  requireSafe(
    trees.filter((tree) => tree.path === target).length === 1 &&
      trees.filter((tree) => tree.ref === localRef).length === 1 &&
      trees.find((tree) => tree.path === target)?.ref === localRef &&
      !trees.find((tree) => tree.path === target)?.locked,
    'worktree-conflict',
  );
  function ref(name: string) {
    return git('for-each-ref', '--format=%(refname) %(objectname)', name)
      .split('\n')
      .find((line) => line.startsWith(name + ' '))
      ?.slice(name.length + 1);
  }
  refresh();
  requireSafe(ref(remoteRef) === expectedHead, 'head-mismatch');
  const dev = ref(devRef);
  if (!dev) throw new Error('missing-dev');
  requireSafe(at('symbolic-ref', 'HEAD').trim() === localRef, 'branch-mismatch');
  const head = at('rev-parse', 'HEAD').trim();
  requireSafe(ref(localRef) === head, 'head-mismatch');
  requireSafe(
    at('ls-files', '-v', '-z')
      .split('\0')
      .every((row) => !row || row.startsWith('H ')),
    'hidden-index-state',
  );
  const status = at(
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=normal',
    '--ignore-submodules=none',
    '--ignored=matching',
  );
  requireSafe(
    status
      .split('\0')
      .every((row) => !row || row === '!! node_modules/' || row === '!! adapters/dsh/client.js'),
    'dirty-worktree',
  );
  const ancestor = (a: string, b: string) => {
    try {
      at('merge-base', '--is-ancestor', a, b);
      return true;
    } catch {
      return false;
    }
  };
  const prepared = head !== expectedHead;
  if (!prepared && ancestor(dev, head)) return { action: 'current', head, dev };
  const base = at('merge-base', dev, expectedHead).trim();
  const previousPatch = patchHash(target, base, expectedHead);
  const prFiles = patchFiles(target, base, expectedHead);
  let merged: string;
  if (!prepared) {
    try {
      at('merge', '--no-edit', '--no-ff', dev);
    } catch {
      try {
        at('merge', '--abort');
      } catch {
        // The merge may have failed before creating state; the worktree stays untouched.
      }
      return { action: 'conflict', previousHead: expectedHead, base };
    }
    merged = at('rev-parse', 'HEAD').trim();
    const parents = at('rev-list', '--parents', '-n', '1', merged).trim().split(' ');
    requireSafe(
      parents.length === 3 && parents[1] === expectedHead && parents[2] === dev,
      'merge-failed',
    );
  } else {
    // Recover a merge prepared by an interrupted or raced push attempt.
    const parents = at('rev-list', '--parents', '-n', '1', head).trim().split(' ');
    requireSafe(
      head !== expectedHead &&
        parents.length === 3 &&
        parents[1] === expectedHead &&
        parents[2] === dev,
      'stale-merge',
    );
    merged = head;
  }
  const patch = patchHash(target, dev, merged);
  const devFiles = patchFiles(target, base, dev);
  const scope = syncScope(prFiles, devFiles, patch !== previousPatch);
  refresh();
  if (ref(remoteRef) !== expectedHead || ref(devRef) !== dev)
    return { action: 'race', previousHead: expectedHead, base };
  if (remote) remote(target, ['push', 'origin', 'HEAD:' + localRef]);
  else at('push', 'origin', 'HEAD:' + localRef);
  const remoteText = remote
    ? remote(primary, ['ls-remote', '--heads', 'origin', branch])
    : git('ls-remote', '--heads', 'origin', branch);
  const pushed = remoteText.split('\t')[0]?.trim();
  requireSafe(pushed === merged, 'push-failed');
  return {
    action: 'synced',
    previousHead: expectedHead,
    head: merged,
    base: dev,
    previousBase: base,
    dev,
    patch,
    previousPatch,
    scope,
    patchChanged: patch !== previousPatch,
    files: [...new Set([...prFiles, ...devFiles])].sort(),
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
      if (id === '--apply') devIdentity({ cwd }).fetch(cwd);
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
