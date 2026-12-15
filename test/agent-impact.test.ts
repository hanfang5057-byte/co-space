import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectChanges, recommend } from '../scripts/agent/impact.mts';
import { scopeNames } from '../scripts/check-scope.mts';
import { prChecks } from '../scripts/check-pr-scope.mts';

test('local checks preserve CI decisions and avoid unrelated builds', () => {
  for (const [file, expected] of [
    ['packages/storage-sqlite/src/schema.ts', ['storage', 'migration']],
    ['test/host-send-concurrency.test.ts', ['sending']],
    ['packages/review-core/src/kernel.ts', ['review-core', 'migration', 'sending']],
    ['apps/browser-extension/background.ts', ['browser-extension']],
    ['apps/cospace-companion/src/main.rs', ['companion']],
    ['apps/site/Site.tsx', ['site']],
    ['docs/guide.md', []],
  ] as const) {
    const report = recommend([file, file]);
    assert.deepEqual(report.modules, expected);
    assert.ok(report.modules.every((m) => scopeNames.includes(m)));
    assert.deepEqual(report.ci, prChecks([file]));
    const commands = report.commands.map((c) => c.command);
    assert.equal(commands.length, new Set(commands).size);
    assert.ok(
      report.commands.every(
        (c) => c.reasons.length === 1 || c.reasons.every((r) => r.includes(file)),
      ),
    );
    assert.equal(commands.includes('npm run e2e:companion'), report.ci.extension);
    assert.equal(commands.includes('npm run build:site'), file.startsWith('apps/site/'));
    assert.equal(commands.includes('npm run build:browser-extension'), report.ci.extension);
    assert.ok(!commands.includes('npm run build:dsh'));
  }
  assert.equal(recommend(['unmapped.xyz']).status, 'unknown');
  assert.ok(
    recommend(['packages/locales/review/en.json']).commands.some(
      (c) => c.command === 'npm run check:locales',
    ),
  );
});
test('committed rename, staged deletion, edits and literal untracked paths survive inspection', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'impact-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  git('init', '-q');
  const commit = () =>
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-qm',
      'fixture',
    );
  mkdirSync(join(cwd, 'packages/storage-sqlite'), { recursive: true });
  const old = 'packages/storage-sqlite/schema.ts';
  for (const file of [old, 'deleted', 'edited']) writeFileSync(join(cwd, file), 'original');
  git('add', '.');
  commit();
  git('update-ref', 'refs/remotes/origin/dev', 'HEAD');
  assert.equal(inspectChanges(cwd).status, 'clean');
  git('mv', old, 'new name');
  commit();
  git('rm', 'deleted');
  writeFileSync(join(cwd, 'edited'), 'new');
  const literal = '$(touch marker) ; space.md';
  writeFileSync(join(cwd, literal), 'literal');
  assert.ok(
    inspectChanges(cwd).commands.some(
      (c) => c.command === 'git diff --check ' + git('rev-parse', 'origin/dev').trim() + ' --',
    ),
  );
  const before = git('status', '--porcelain');
  assert.deepEqual(
    inspectChanges(cwd).files,
    [old, 'new name', 'edited', 'deleted', literal].sort(),
  );
  assert.deepEqual(inspectChanges(cwd, 'HEAD').files, ['edited', 'deleted', literal].sort());
  assert.ok(inspectChanges(cwd).ci.migration);
  const cli = join(import.meta.dirname, '../scripts/agent/impact.mts');
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [cli, '--json', ...args], { cwd, encoding: 'utf8' });
  assert.deepEqual(JSON.parse(run().stdout), inspectChanges(cwd));
  const invalid = run('--base', '--help');
  assert.equal(invalid.status, 2);
  assert.deepEqual(JSON.parse(invalid.stdout), { status: 'invalid-base' });
  assert.equal(git('status', '--porcelain'), before);
  assert.equal(existsSync(join(cwd, 'marker')), false);
});

test('batch validation tiers retain TS checks and escalate shared or uncertain edits', () => {
  assert.equal(recommend(['docs/guide.md']).tier, 'docs');
  const site = recommend(['apps/site/Site.tsx']);
  assert.equal(site.tier, 'focused');
  for (const name of ['typecheck', 'lint', 'format:check'])
    assert.ok(site.commands.some((c) => c.command === 'npm run ' + name));
  for (const paths of [
    ['apps/site/a.ts', 'apps/browser-extension/b.ts'],
    ['packages/review-core/a.ts'],
    ['packages/storage-indexeddb/a.ts'],
    ['scripts/agent/batch.mts'],
    ['docs/agent-automation.md'],
    ['unmapped.xyz'],
    ['package.json'],
  ]) {
    const result = recommend(paths);
    assert.equal(result.tier, 'full');
    assert.equal(result.commands.filter((c) => c.command === 'npm run check').length, 1);
  }
});
