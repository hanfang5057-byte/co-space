import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inspectChanges, recommend } from '../scripts/agent/impact.mts';
import { scopeNames } from '../scripts/check-scope.mts';
import { prChecks } from '../scripts/check-pr-scope.mts';
import { E2E_SCENARIOS } from '../scripts/lib/companion-e2e-report.mts';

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

test('acceptance recommendations separate docs, browser, DSH and unknown changes', () => {
  const docs = recommend(['docs/guide.md', '.agents/skills/example/SKILL.md']);
  assert.equal(docs.acceptance.status, 'not_applicable');
  assert.deepEqual(docs.acceptance.hosts, []);
  assert.deepEqual(docs.acceptance.reasons, ['no real-host path in the diff']);

  const tooling = recommend(['scripts/agent/impact.mts', 'test/agent-impact.test.ts']);
  assert.equal(tooling.acceptance.status, 'not_applicable');

  const browser = recommend(['apps/browser-extension/background.ts']);
  assert.equal(browser.acceptance.status, 'planned');
  assert.deepEqual(
    browser.acceptance.hosts.map((host) => host.host),
    ['browser-extension'],
  );
  assert.deepEqual(browser.acceptance.hosts[0]?.standard, [...E2E_SCENARIOS]);
  assert.equal(browser.acceptance.hosts[0]?.exploratory, true);

  const dsh = recommend(['adapters/dsh/index.ts']);
  assert.deepEqual(
    dsh.acceptance.hosts.map((host) => host.host),
    ['dsh'],
  );
  assert.deepEqual(dsh.acceptance.hosts[0]?.standard, ['dsh']);
  assert.equal(dsh.acceptance.hosts[0]?.exploratory, false);

  const shared = recommend(['packages/review-core/src/kernel.ts']);
  assert.deepEqual(
    shared.acceptance.hosts.map((host) => host.host),
    ['browser-extension', 'dsh'],
  );

  const locale = recommend(['packages/locales/review/en.json']);
  assert.deepEqual(
    locale.acceptance.hosts.map((host) => host.host),
    ['browser-extension', 'dsh'],
  );

  // Each storage backend and the profile package serve one host only.
  const sqlite = recommend(['packages/storage-sqlite/index.ts']);
  assert.deepEqual(
    sqlite.acceptance.hosts.map((host) => host.host),
    ['dsh'],
  );
  const indexeddb = recommend(['packages/storage-indexeddb/index.ts']);
  assert.deepEqual(
    indexeddb.acceptance.hosts.map((host) => host.host),
    ['browser-extension'],
  );
  const profile = recommend(['packages/profile/index.ts']);
  assert.ok(
    profile.acceptance.hosts.some(
      (host) => host.host === 'dsh' && host.reasons.includes('DSH profile data'),
    ),
  );
  const migration = recommend(['scripts/migrate-data.mts']);
  assert.deepEqual(
    migration.acceptance.hosts.map((host) => host.host),
    ['dsh'],
  );

  const site = recommend(['apps/site/Site.tsx']);
  assert.equal(site.acceptance.status, 'unknown');
  assert.deepEqual(site.acceptance.hosts, []);
  assert.deepEqual(site.acceptance.uncovered, ['apps/site/Site.tsx']);

  // A planned lane must never hide another product path that has no lane.
  const mixed = recommend(['apps/browser-extension/background.ts', 'apps/site/Site.tsx']);
  assert.equal(mixed.acceptance.status, 'partial');
  assert.deepEqual(
    mixed.acceptance.hosts.map((host) => host.host),
    ['browser-extension'],
  );
  assert.deepEqual(mixed.acceptance.uncovered, ['apps/site/Site.tsx']);
  assert.ok(
    mixed.acceptance.reasons.includes('no configured real-host lane for: apps/site/Site.tsx'),
  );

  const mixedWithDocs = recommend(['apps/browser-extension/background.ts', 'docs/guide.md']);
  assert.equal(mixedWithDocs.acceptance.status, 'planned');
  assert.deepEqual(mixedWithDocs.acceptance.uncovered, []);

  const unknown = recommend(['unmapped.xyz']);
  assert.equal(unknown.acceptance.status, 'unknown');
  assert.deepEqual(unknown.acceptance.uncovered, ['unmapped.xyz']);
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
