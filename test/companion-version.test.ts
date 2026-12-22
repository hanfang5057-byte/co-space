import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { compareCompanionVersions } from '../apps/browser-extension/companion-version.ts';

const root = path.resolve(import.meta.dirname, '..');

test('companion versions compare stable numeric parts', () => {
  assert.equal(compareCompanionVersions('0.10.0', '0.9.9'), 1);
  assert.equal(compareCompanionVersions('1.2.3', '1.2.3'), 0);
  assert.equal(compareCompanionVersions('1.2.3', '2.0.0'), -1);
});

test('companion version comparison rejects prerelease and malformed values', () => {
  assert.equal(compareCompanionVersions('1.2.3-rc.1', '1.2.3'), null);
  assert.equal(compareCompanionVersions('01.2.3', '1.2.3'), null);
});

for (const startVersion of ['0.3.7', '0.3.8'] as const) {
  test(
    `bumping Companion version ${startVersion} keeps the fixed contract check${startVersion === '0.3.8' ? ' and native replay' : ''} valid`,
    { timeout: 300_000 },
    async (t) => {
      const workspace = await mkdtemp(
        path.join(os.tmpdir(), `cospace-companion-bump-${startVersion}-`),
      );
      t.after(() => rm(workspace, { recursive: true, force: true }));
      for (const relative of [
        'scripts/generate-mcp-contract.mts',
        'scripts/compare-semver.mts',
        'scripts/cospace-companion-release-intent.mts',
        'scripts/companion-contract.mts',
        'release/cospace-companion-version.json',
        'apps/cospace-companion',
      ]) {
        const destination = path.join(workspace, relative);
        await mkdir(path.dirname(destination), { recursive: true });
        await cp(path.join(root, relative), destination, {
          recursive: true,
          filter: (source) => !source.split(path.sep).includes('target'),
        });
      }
      for (const dir of ['packages', 'node_modules']) {
        await symlink(path.join(root, dir), path.join(workspace, dir), 'junction');
      }
      await writeFile(
        path.join(workspace, 'release/cospace-companion-version.json'),
        `${JSON.stringify({ version: startVersion }, null, 2)}\n`,
      );
      if (startVersion === '0.3.8') {
        const lockPath = path.join(workspace, 'apps/cospace-companion/Cargo.lock');
        const lock = await readFile(lockPath, 'utf8');
        await writeFile(lockPath, lock.replace(/\r?\n/g, '\r\n'));
      }
      const run = (
        command: string,
        args: readonly string[],
        env: NodeJS.ProcessEnv = process.env,
        timeout = 60_000,
      ) =>
        spawnSync(command, args, {
          cwd: workspace,
          encoding: 'utf8',
          env,
          timeout,
        });
      const fail = (label: string, result: ReturnType<typeof run>) => {
        assert.equal(
          result.status,
          0,
          `${label} failed:\n${result.stdout ?? ''}\n${result.stderr ?? ''}`,
        );
      };
      fail(
        'sync start version',
        run(process.execPath, ['scripts/cospace-companion-release-intent.mts', 'sync']),
      );
      fail(
        'version check before bump',
        run(process.execPath, ['scripts/cospace-companion-release-intent.mts', 'check']),
      );
      const script = 'scripts/cospace-companion-release-intent.mts';
      const contract = path.join(workspace, 'apps/cospace-companion/contract/mcp-contract.json');
      const catalogVersion = async () =>
        JSON.parse(await readFile(contract, 'utf8')).catalog.serverInfo.version;
      assert.equal(await catalogVersion(), startVersion);
      fail(
        'advance',
        run(process.execPath, [
          script,
          ...(startVersion === '0.3.7' ? ['set', '0.3.8'] : ['bump']),
        ]),
      );
      const [major, minor, patch] = startVersion.split('.').map(Number) as [number, number, number];
      const expectedVersion = `${major}.${minor}.${patch + 1}`;
      const marker = JSON.parse(
        await readFile(path.join(workspace, 'release/cospace-companion-version.json'), 'utf8'),
      ) as { version: string };
      assert.equal(marker.version, expectedVersion);
      assert.equal(await catalogVersion(), expectedVersion);
      await writeFile(contract, '{}');
      assert.equal(run(process.execPath, [script, 'check']).status, 1);
      fail('repair', run(process.execPath, [script, 'sync']));
      assert.equal(await catalogVersion(), expectedVersion);
      fail(
        'version check',
        run(process.execPath, ['scripts/cospace-companion-release-intent.mts', 'check']),
      );
      fail('contract check', run(process.execPath, ['scripts/companion-contract.mts', '--check']));
      if (startVersion === '0.3.8') {
        fail(
          'Rust contract replay',
          run(
            'cargo',
            [
              'test',
              '--locked',
              '--manifest-path',
              'apps/cospace-companion/Cargo.toml',
              '--test',
              'contract',
            ],
            { ...process.env, CARGO_TARGET_DIR: path.join(workspace, 'cargo-target') },
            240_000,
          ),
        );
      }
    },
  );
}
