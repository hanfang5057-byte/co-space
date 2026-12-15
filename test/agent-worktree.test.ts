import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  reviewEvidence,
  sweepMerged,
  syncIssueBranch,
  syncScope,
  worktree,
} from '../scripts/agent/worktree.mts';

function fixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'worktree-')));
  const cwd = join(root, 'repo');
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'dev');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(cwd, 'file'), 'before');
  git('add', '.');
  git('commit', '-qm', 'start');
  const dev = 'refs/remotes/origin/dev';
  git('update-ref', dev, 'HEAD');
  const path = (n: number) => join(root, 'issue-' + n, 'repo');
  const run = (n: number, mode: 'ensure' | 'preview' | 'apply' = 'ensure', prs: unknown[] = []) =>
    worktree(cwd, root, n, mode, () => prs);
  return {
    cwd,
    root,
    git,
    run,
    path,
    dev,
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}
test('resume isolated local and remote branches and preserve conflicts', (t) => {
  const { git, run, path, dispose } = fixture();
  t.after(dispose);
  git('branch', 'codex/issue-1');
  assert.equal(run(1).source, 'local');
  git('update-ref', 'refs/remotes/origin/codex/issue-2', 'HEAD');
  assert.equal(run(2).source, 'remote');
  assert.equal(run(2).action, 'reused');
  writeFileSync(join(path(1), 'extra'), 'preserve');
  assert.throws(() => run(1), /dirty-worktree/u);
  assert.ok(existsSync(join(path(1), 'extra')));
  mkdirSync(path(3), { recursive: true });
  assert.throws(() => run(3), /path-conflict/u);
  git('-C', path(2), 'commit', '--allow-empty', '-qm', 'unpublished');
  assert.throws(() => run(2), /unpushed/u);
  assert.throws(() => run(2, 'apply'), /unpushed/u);
  assert.ok(existsSync(path(2)));
});

function syncFixture() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'sync-')));
  const remote = join(root, 'origin.git');
  execFileSync('git', ['init', '--bare', '-q', remote]);
  const cwd = join(root, 'repo');
  mkdirSync(cwd);
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'dev');
  git('config', 'user.name', 'Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  writeFileSync(join(cwd, 'file'), 'start');
  git('add', '.');
  git('commit', '-qm', 'start');
  git('remote', 'add', 'origin', remote);
  git('push', '-q', '-u', 'origin', 'dev');
  const path = (n: number) => join(root, 'issue-' + n, 'repo');
  const head = (dir: string) =>
    execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const commit = (dir: string, file: string, content: string) => {
    mkdirSync(dirname(join(dir, file)), { recursive: true });
    writeFileSync(join(dir, file), content);
    git('-C', dir, 'add', '.');
    git('-C', dir, 'commit', '-qm', file);
  };
  const push = (dir: string, ref: string) => git('-C', dir, 'push', '-q', 'origin', ref);
  const setRemote = (branch: string, sha: string) =>
    git('update-ref', 'refs/remotes/origin/' + branch, sha);
  const remoteHead = (branch: string) =>
    execFileSync('git', ['-C', remote, 'rev-parse', 'refs/heads/' + branch], {
      encoding: 'utf8',
    }).trim();
  return {
    root,
    cwd,
    remote,
    path,
    head,
    commit,
    push,
    setRemote,
    remoteHead,
    ensure: (n: number) => worktree(cwd, root, n, 'ensure', () => []),
    dispose: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('sync merges dev into the head, keeps the patch and records its scope', (t) => {
  const s = syncFixture();
  t.after(s.dispose);
  s.ensure(1);
  s.commit(s.path(1), 'docs/feature.md', 'feature');
  const before = s.head(s.path(1));
  s.push(s.path(1), 'HEAD:codex/issue-1');
  s.setRemote('codex/issue-1', before);
  s.commit(s.cwd, 'docs/sync.md', 'sync');
  const dev = s.head(s.cwd);
  s.push(s.cwd, 'dev');
  s.setRemote('dev', dev);
  const out = syncIssueBranch(s.cwd, s.root, 1, before);
  assert.equal(out.action, 'synced');
  assert.equal(out.previousHead, before);
  assert.equal(out.patchChanged, false);
  assert.equal(out.scope, 'auto');
  const after = s.head(s.path(1));
  assert.equal(out.head, after);
  assert.equal(s.remoteHead('codex/issue-1'), after);
  assert.equal(
    execFileSync('git', ['-C', s.path(1), 'rev-list', '--parents', '-n', '1', after], {
      encoding: 'utf8',
    })
      .trim()
      .split(' ').length,
    3,
  );
  const evidence = reviewEvidence(s.cwd, s.root, 1, after);
  assert.equal(evidence.head, after);
  assert.equal(evidence.base, dev);
  assert.match(evidence.patch, /^[a-f0-9]{64}$/u);
  assert.ok(evidence.files.includes('docs/feature.md'));
  assert.deepEqual(syncIssueBranch(s.cwd, s.root, 1, after), {
    action: 'current',
    head: after,
    dev,
  });
});

test('sync aborts a real conflict and preserves the head and worktree', (t) => {
  const s = syncFixture();
  t.after(s.dispose);
  s.ensure(2);
  s.commit(s.path(2), 'file', 'feature');
  const before = s.head(s.path(2));
  s.push(s.path(2), 'HEAD:codex/issue-2');
  s.setRemote('codex/issue-2', before);
  s.commit(s.cwd, 'file', 'dev');
  const dev = s.head(s.cwd);
  s.push(s.cwd, 'dev');
  s.setRemote('dev', dev);
  assert.equal(syncIssueBranch(s.cwd, s.root, 2, before).action, 'conflict');
  assert.equal(s.head(s.path(2)), before);
  assert.equal(s.remoteHead('codex/issue-2'), before);
  assert.equal(
    execFileSync('git', ['-C', s.path(2), 'status', '--porcelain=v1'], { encoding: 'utf8' }),
    '',
  );
});

test('sync stops on a race and recovers the prepared merge without rewriting history', (t) => {
  const s = syncFixture();
  t.after(s.dispose);
  s.ensure(3);
  s.commit(s.path(3), 'docs/race.md', 'race');
  const before = s.head(s.path(3));
  s.push(s.path(3), 'HEAD:codex/issue-3');
  s.setRemote('codex/issue-3', before);
  s.commit(s.cwd, 'docs/dev.md', 'dev');
  s.push(s.cwd, 'dev');
  s.setRemote('dev', s.head(s.cwd));
  let calls = 0;
  const refresh = () => {
    calls += 1;
    if (calls === 2) s.setRemote('codex/issue-3', s.head(s.cwd));
  };
  assert.equal(syncIssueBranch(s.cwd, s.root, 3, before, refresh).action, 'race');
  assert.equal(s.remoteHead('codex/issue-3'), before);
  s.setRemote('codex/issue-3', before);
  assert.equal(syncIssueBranch(s.cwd, s.root, 3, before).action, 'synced');
  assert.equal(s.remoteHead('codex/issue-3'), s.head(s.path(3)));
});

test('sync scope only trusts a clean patch and excludes sensitive or code dependencies', () => {
  assert.equal(syncScope(['docs/a.md'], ['docs/b.md'], false), 'auto');
  assert.equal(syncScope(['docs/a.md'], ['test/agent-impact.test.ts'], false), 'auto');
  assert.equal(
    syncScope(['packages/review-core/src/a.ts'], ['packages/review-core/src/b.ts'], false),
    'incremental',
  );
  assert.equal(
    syncScope(['packages/review-core/src/a.ts'], ['scripts/agent/batch.mts'], false),
    'full',
  );
  assert.equal(syncScope(['docs/a.md'], ['docs/b.md'], true), 'full');
});

test('sync scopes a code dependency as incremental and a sensitive path as full', (t) => {
  const s = syncFixture();
  t.after(s.dispose);
  s.ensure(4);
  s.commit(s.path(4), 'packages/review-core/src/a.ts', 'a');
  const before = s.head(s.path(4));
  s.push(s.path(4), 'HEAD:codex/issue-4');
  s.setRemote('codex/issue-4', before);
  s.commit(s.cwd, 'packages/review-core/src/b.ts', 'b');
  s.push(s.cwd, 'dev');
  s.setRemote('dev', s.head(s.cwd));
  assert.equal(syncIssueBranch(s.cwd, s.root, 4, before).scope, 'incremental');

  s.ensure(5);
  s.commit(s.path(5), 'docs/a.md', 'a');
  const sensitive = s.head(s.path(5));
  s.push(s.path(5), 'HEAD:codex/issue-5');
  s.setRemote('codex/issue-5', sensitive);
  s.commit(s.cwd, 'scripts/agent/sensitive.mts', 'x');
  s.push(s.cwd, 'dev');
  s.setRemote('dev', s.head(s.cwd));
  assert.equal(syncIssueBranch(s.cwd, s.root, 5, sensitive).scope, 'full');
});
test('cleanup requires the reviewed merged head and preserves a second task', (t) => {
  const { git, run, path, dev, dispose } = fixture();
  t.after(dispose);
  assert.equal(run(1).source, 'dev');
  run(2);
  const dir = path(1);
  writeFileSync(join(dir, 'file'), 'after');
  assert.throws(() => run(1), /dirty/u);
  git('-C', dir, 'commit', '-qam', 'feature');
  const head = git('-C', dir, 'rev-parse', 'HEAD');
  git('update-ref', 'refs/remotes/origin/codex/issue-1', head);
  const pr = {
    number: 10,
    headRefName: 'codex/issue-1',
    headRefOid: head,
    baseRefName: 'dev',
    isCrossRepository: false,
    body: 'Closes #1\n<!-- cospace-reviewed ' + head + ' -->',
    state: 'OPEN',
  };
  assert.equal(run(1, 'ensure', [pr]).source, 'pr');
  assert.throws(() => run(1, 'apply', [pr]), /unverified/u);
  assert.throws(() => run(1, 'apply', [{ ...pr, state: 'CLOSED' }]), /unverified/u);
  assert.throws(() => run(1, 'ensure', [pr, pr]), /ambiguous/u);
  assert.throws(() => run(1, 'ensure', [{ ...pr, headRefOid: 'a'.repeat(40) }]), /head-mismatch/u);
  git('merge', '--squash', 'codex/issue-1');
  git('commit', '-qm', 'squash');
  const merged = { ...pr, state: 'MERGED', mergeCommit: { oid: git('rev-parse', 'HEAD') } };
  assert.throws(() => run(1, 'apply', [merged]));
  git('update-ref', dev, 'HEAD');
  assert.throws(() => run(1, 'apply', [{ ...merged, body: 'Closes #1' }]), /unverified/u);
  assert.equal(run(1, 'preview', [merged]).action, 'would-remove');
  assert.ok(existsSync(dir));
  for (const flag of ['assume-unchanged', 'skip-worktree']) {
    git('-C', dir, 'update-index', '--' + flag, 'file');
    writeFileSync(join(dir, 'file'), 'private edit');
    assert.throws(() => run(1, 'apply', [merged]), /hidden-index-state/u);
    assert.ok(existsSync(dir));
    writeFileSync(join(dir, 'file'), 'after');
    git('-C', dir, 'update-index', '--no-' + flag, 'file');
  }
  assert.equal(run(1, 'apply', [merged]).action, 'removed');
  assert.ok(!existsSync(dir));
  assert.equal(git('branch', '--list', 'codex/issue-1'), '');
  assert.equal(git('rev-parse', 'origin/codex/issue-1'), head);
  assert.equal(run(2).action, 'reused');
});

test('batch sweep handles pruned squash heads, generated outputs and orphan branches without touching active work', (t) => {
  const { git, run, path, dev, dispose, cwd, root } = fixture();
  t.after(dispose);
  writeFileSync(join(cwd, '.gitignore'), 'node_modules/\nadapters/dsh/client.js\n.env\n');
  git('add', '.gitignore');
  git('commit', '-qm', 'ignore builds');
  git('update-ref', dev, 'HEAD');
  const prs = new Map<string, unknown[]>();
  for (const id of [1, 2, 3, 4, 5, 6, 7]) {
    run(id);
    writeFileSync(join(path(id), 'feature-' + id), 'feature');
    git('-C', path(id), 'add', '.');
    git('-C', path(id), 'commit', '-qm', 'feature');
    const branch = 'codex/issue-' + id;
    const head = git('rev-parse', branch);
    git('merge', '--squash', branch);
    git('commit', '-qm', 'squash');
    prs.set(branch, [
      {
        number: 100 + id,
        headRefName: branch,
        headRefOid: head,
        baseRefName: 'dev',
        isCrossRepository: false,
        body: 'Closes #' + id + '\n<!-- cospace-reviewed ' + head + ' -->',
        state: id === 4 ? 'OPEN' : 'MERGED',
        mergeCommit: { oid: git('rev-parse', 'HEAD') },
      },
    ]);
  }
  git('update-ref', dev, 'HEAD');
  git('branch', 'codex/unrelated');
  mkdirSync(join(path(1), 'node_modules'));
  writeFileSync(join(path(1), 'node_modules', 'file'), 'installed');
  mkdirSync(join(path(1), 'adapters', 'dsh'), { recursive: true });
  writeFileSync(join(path(1), 'adapters', 'dsh', 'client.js'), 'built');
  writeFileSync(join(path(2), '.env'), 'keep');
  git('worktree', 'remove', path(3));
  git('-C', path(5), 'commit', '--allow-empty', '-qm', 'local only');
  writeFileSync(join(path(6), 'file'), 'user edit');
  const legacy = join(cwd, '.worktrees', 'issue-7');
  mkdirSync(join(cwd, '.worktrees'));
  git('worktree', 'move', path(7), legacy);
  const sweep = (apply: boolean) => sweepMerged(cwd, root, apply, (_, branch) => prs.get(branch));
  assert.equal(sweep(false).filter((r) => r.action === 'would-remove').length, 3);
  assert.ok(existsSync(path(1)));
  assert.equal(sweep(true).filter((r) => r.action === 'removed').length, 3);
  assert.ok(!existsSync(path(1)));
  assert.ok(!existsSync(legacy));
  assert.equal(git('branch', '--list', 'codex/issue-1', 'codex/issue-3'), '');
  assert.ok(git('branch', '--list', 'codex/unrelated'));
  for (const id of [2, 4, 5, 6]) assert.ok(existsSync(path(id)));
  assert.ok(existsSync(join(path(2), '.env')));
  assert.ok(sweep(true).every((r) => r.action === 'preserved'));
});

test('only live planning sweeps once before querying the queue', async () => {
  const { batchClient } = await import('../scripts/agent/batch.mts');
  const calls: string[][] = [];
  const execute = batchClient({
    pages: () => {
      if (calls.length) throw new Error('stop-before-report');
      return [];
    },
    run: (bin, args) => {
      assert.equal(bin, process.execPath);
      calls.push(args);
      return '[]';
    },
  });
  execute(['plan', '3']);
  assert.throws(() => execute(['plan', '0', '--record']));
  assert.deepEqual(calls, []);
  assert.throws(() => execute(['plan', '3', '--record']), /stop-before-report/u);
  assert.deepEqual(calls, [['scripts/agent/worktree.mts', 'sweep', '--apply']]);
});
