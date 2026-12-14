import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { worktree } from '../scripts/agent/worktree.mts';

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
  return { git, run, path, dev, dispose: () => rmSync(root, { recursive: true, force: true }) };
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
