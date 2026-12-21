import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  chooseInstallTarget,
  evaluateLocalPlugin,
  installCommand,
  linkLocalBuild,
  parseDevOptions,
  readProfileManifestFacts,
  resolveProfileTargets,
  shouldRebuild,
} from '../scripts/dev-dsh.mts';
import type { ProfileInspection, ProfileTarget } from '../scripts/dev-dsh.mts';

/** Build one inspection from the fields an install decision reads. */
function inspectionFor(
  name: string,
  linkedDirectory: string | null,
  localBuildDirectory: string,
  bundles: readonly string[] = [],
): ProfileInspection {
  const evidence = {
    manifest: { bundles, dependencies: [] },
    linkedDirectory,
    localBuildDirectory,
  };
  return {
    target: { name, directory: path.join(path.sep, 'profiles', name) },
    evidence,
    status: evaluateLocalPlugin(evidence),
  };
}

test('dev watcher rebuilds for plugin sources and copied resources', () => {
  assert.equal(shouldRebuild('packages/review-ui/src/SpaceApp.tsx'), true);
  assert.equal(shouldRebuild('packages/review-ui/src/space.css'), true);
  assert.equal(shouldRebuild('packages/storage-sqlite/src/review-storage.ts'), true);
  assert.equal(shouldRebuild('./adapters/dsh/client/index.tsx'), true);
  assert.equal(shouldRebuild('adapters/dsh/package.json'), true);
  assert.equal(shouldRebuild('assets/cospace-icon.svg'), true);
  assert.equal(shouldRebuild('adapters/dsh/package-docs/DETAIL.zh.md'), true);
});

test('dev watcher ignores generated output, dependencies and unrelated paths', () => {
  assert.equal(shouldRebuild('adapters/dsh/client.js'), false);
  assert.equal(shouldRebuild('adapters/dsh/dist/client.js'), false);
  assert.equal(shouldRebuild('packages/review-ui/node_modules/react/index.js'), false);
  assert.equal(shouldRebuild('package.json'), false);
  assert.equal(shouldRebuild('scripts/build-client.mts'), false);
  assert.equal(shouldRebuild('packages/review-ui/.DS_Store'), false);
  assert.equal(shouldRebuild('packages/review-ui/src'), false);
});

test('dev watcher normalizes Windows separators', () => {
  assert.equal(shouldRebuild('packages\\review-ui\\src\\locale.ts'), true);
  assert.equal(shouldRebuild('dist\\dsh-plugin\\client.js'), false);
});

test('dev watcher parses the profile and install options', () => {
  assert.deepEqual(parseDevOptions([]), { kind: 'run', options: { install: false } });
  assert.deepEqual(parseDevOptions(['--profile', 'web']), {
    kind: 'run',
    options: { profile: 'web', install: false },
  });
  assert.deepEqual(parseDevOptions(['--profile=web', '--install']), {
    kind: 'run',
    options: { profile: 'web', install: true },
  });
  assert.equal(parseDevOptions(['--help']).kind, 'help');
  assert.equal(parseDevOptions(['-h']).kind, 'help');
});

test('dev watcher rejects unusable arguments', () => {
  assert.equal(parseDevOptions(['--profile']).kind, 'error');
  assert.equal(parseDevOptions(['--profile', '']).kind, 'error');
  assert.equal(parseDevOptions(['--profile', '--install']).kind, 'error');
  assert.equal(parseDevOptions(['--profile', 'node_modules']).kind, 'error');
  assert.equal(parseDevOptions(['--profile', '../web']).kind, 'error');
  assert.equal(parseDevOptions(['--profile', 'a/b']).kind, 'error');
  assert.equal(parseDevOptions(['--profile', 'web', '--profile', 'desktop']).kind, 'error');
  assert.equal(parseDevOptions(['--unknown']).kind, 'error');
  assert.equal(parseDevOptions(['web']).kind, 'error');
});

test('dev watcher reads only a well-formed DSH profile manifest', () => {
  assert.deepEqual(
    readProfileManifestFacts({
      dependencies: { 'dsh-plugin-space': 'link:../dist' },
      dsh: { profile: { bundles: ['dsh-plugin-space'] } },
    }),
    { bundles: ['dsh-plugin-space'], dependencies: ['dsh-plugin-space'] },
  );
  assert.equal(readProfileManifestFacts({}), null);
  assert.equal(readProfileManifestFacts({ dsh: { profile: { bundles: [1] } } }), null);
  assert.equal(readProfileManifestFacts({ dsh: { profile: {} } }), null);
  assert.equal(readProfileManifestFacts(null), null);
});

test('dev watcher treats only a listed, locally linked package as installed', () => {
  const localBuild = '/repo/adapters/dsh/dist';
  const manifest = { bundles: ['dsh-plugin-space'], dependencies: ['dsh-plugin-space'] };
  assert.deepEqual(
    evaluateLocalPlugin({ manifest, linkedDirectory: localBuild, localBuildDirectory: localBuild }),
    { installed: true, gaps: [] },
  );
  assert.deepEqual(
    evaluateLocalPlugin({
      manifest: null,
      linkedDirectory: localBuild,
      localBuildDirectory: localBuild,
    }),
    { installed: false, gaps: ['missing-manifest'] },
  );
  assert.deepEqual(
    evaluateLocalPlugin({
      manifest: { bundles: [], dependencies: [] },
      linkedDirectory: localBuild,
      localBuildDirectory: localBuild,
    }),
    { installed: false, gaps: ['missing-bundle-entry'] },
  );
  assert.deepEqual(
    evaluateLocalPlugin({ manifest, linkedDirectory: null, localBuildDirectory: localBuild }),
    { installed: false, gaps: ['missing-link'] },
  );
  assert.deepEqual(
    evaluateLocalPlugin({
      manifest,
      linkedDirectory:
        '/repo/node_modules/.pnpm/dsh-plugin-space@0.1.9/node_modules/dsh-plugin-space',
      localBuildDirectory: localBuild,
    }),
    { installed: false, gaps: ['foreign-link'] },
  );
});

test('dev watcher resolves the DSH profile it should check', async () => {
  const userHome = path.resolve(path.sep, 'home', 'me');
  const profiles: readonly ProfileTarget[] = [
    { name: 'web', directory: path.join(userHome, '.dsh', 'profiles', 'web') },
  ];
  const discover = async () => profiles;

  const scanned = await resolveProfileTargets(undefined, { userHome }, discover);
  assert.equal(scanned.source, 'home');
  assert.equal(scanned.home, path.join(userHome, '.dsh'));
  assert.deepEqual(scanned.targets, profiles);

  const named = await resolveProfileTargets('web', { userHome }, discover);
  assert.equal(named.source, 'argument');
  assert.deepEqual(named.targets, [
    { name: 'web', directory: path.join(userHome, '.dsh', 'profiles', 'web') },
  ]);

  const mounted = await resolveProfileTargets(
    'web',
    { userHome, profileDirectory: path.resolve(path.sep, 'mnt', 'web') },
    discover,
  );
  assert.equal(mounted.source, 'argument');
  assert.deepEqual(mounted.targets, [
    { name: 'web', directory: path.resolve(path.sep, 'mnt', 'web') },
  ]);

  const fromDirectory = await resolveProfileTargets(
    undefined,
    { userHome, profileDirectory: path.resolve(path.sep, 'mnt', 'desktop') },
    discover,
  );
  assert.equal(fromDirectory.source, 'environment-directory');
  assert.deepEqual(fromDirectory.targets, [
    { name: 'desktop', directory: path.resolve(path.sep, 'mnt', 'desktop') },
  ]);

  const fromName = await resolveProfileTargets(
    undefined,
    { userHome, profileName: 'tui' },
    discover,
  );
  assert.equal(fromName.source, 'environment-name');
  assert.deepEqual(fromName.targets, [
    { name: 'tui', directory: path.join(userHome, '.dsh', 'profiles', 'tui') },
  ]);
});

test('dev watcher prints a runnable install command', () => {
  assert.equal(
    installCommand('web', path.join(path.sep, 'repo', 'adapters', 'dsh', 'dist')),
    `dsh plugin --profile web add ${process.platform === 'win32' ? '"' : ''}${path.join(path.sep, 'repo', 'adapters', 'dsh', 'dist')}${process.platform === 'win32' ? '"' : ''}`,
  );
  assert.equal(
    installCommand('web', path.join(path.sep, 'repo with space', 'adapters', 'dsh', 'dist')),
    `dsh plugin --profile web add "${path.join(path.sep, 'repo with space', 'adapters', 'dsh', 'dist')}"`,
  );
});

test('dev watcher installs into the profile already linked to this build', () => {
  const localBuild = path.join(path.sep, 'repo', 'adapters', 'dsh', 'dist');
  const web = inspectionFor('web', localBuild, localBuild);
  const desktop = inspectionFor('desktop', path.join(path.sep, 'installed', 'space'), localBuild);
  assert.deepEqual(chooseInstallTarget([desktop, web]), { chosen: web });
});

test('dev watcher never auto-targets the Desktop profile', () => {
  const localBuild = path.join(path.sep, 'repo', 'adapters', 'dsh', 'dist');
  const web = inspectionFor('web', path.join(path.sep, 'other', 'space'), localBuild);
  const desktop = inspectionFor('desktop', path.join(path.sep, 'other', 'space'), localBuild);
  assert.deepEqual(chooseInstallTarget([desktop, web]), { chosen: web });
});

test('dev watcher reports ambiguous install targets and installed profiles', () => {
  const localBuild = path.join(path.sep, 'repo', 'adapters', 'dsh', 'dist');
  const web = inspectionFor('web', localBuild, localBuild);
  const tui = inspectionFor('tui', localBuild, localBuild);
  const choice = chooseInstallTarget([tui, web]);
  assert.ok(choice !== null && 'ambiguous' in choice);
  if (choice !== null && 'ambiguous' in choice) {
    assert.deepEqual(
      choice.ambiguous.map((inspection) => inspection.target.name),
      ['tui', 'web'],
    );
  }
  const installed = inspectionFor('web', localBuild, localBuild, ['dsh-plugin-space']);
  assert.equal(chooseInstallTarget([installed]), null);
});

test('dev watcher links the staged build into a profile without pnpm', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cospace-dev-dsh-'));
  try {
    const profileDirectory = path.join(home, 'profiles', 'web');
    const buildDirectory = path.join(home, 'adapters', 'dsh', 'dist');
    await mkdir(profileDirectory, { recursive: true });
    await mkdir(buildDirectory, { recursive: true });
    const manifestPath = path.join(profileDirectory, 'package.json');
    await writeFile(
      manifestPath,
      `${JSON.stringify(
        {
          name: 'dsh-profile-web',
          private: true,
          dsh: { profile: { bundles: ['@deepseek-ai/dsh-base'] } },
        },
        null,
        2,
      )}\n`,
    );
    const build = await realpath(buildDirectory);

    assert.equal(await linkLocalBuild({ name: 'web', directory: profileDirectory }, build), true);
    const written = await readFile(manifestPath, 'utf8');
    assert.deepEqual(readProfileManifestFacts(JSON.parse(written))?.bundles, [
      '@deepseek-ai/dsh-base',
      'dsh-plugin-space',
    ]);
    assert.ok(written.includes(JSON.stringify(`link:${build}`)));
    assert.equal(
      await realpath(path.join(profileDirectory, 'node_modules', 'dsh-plugin-space')),
      build,
    );

    // A second run keeps the entry unique and the link in place.
    assert.equal(await linkLocalBuild({ name: 'web', directory: profileDirectory }, build), true);
    const again = await readFile(manifestPath, 'utf8');
    assert.deepEqual(readProfileManifestFacts(JSON.parse(again))?.bundles, [
      '@deepseek-ai/dsh-base',
      'dsh-plugin-space',
    ]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('dev watcher keeps a conflicting profile copy as a backup', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cospace-dev-dsh-'));
  try {
    const profileDirectory = path.join(home, 'profiles', 'web');
    const buildDirectory = path.join(home, 'adapters', 'dsh', 'dist');
    const installedDirectory = path.join(profileDirectory, 'node_modules', 'dsh-plugin-space');
    await mkdir(installedDirectory, { recursive: true });
    await mkdir(buildDirectory, { recursive: true });
    await writeFile(path.join(installedDirectory, 'index.js'), '// installed copy\n');
    await writeFile(
      path.join(profileDirectory, 'package.json'),
      `${JSON.stringify(
        {
          name: 'dsh-profile-web',
          private: true,
          dependencies: { 'dsh-plugin-space': '^0.1.9' },
          dsh: { profile: { bundles: ['dsh-plugin-space'] } },
        },
        null,
        2,
      )}\n`,
    );
    const build = await realpath(buildDirectory);

    assert.equal(await linkLocalBuild({ name: 'web', directory: profileDirectory }, build), true);
    const entries = await readdir(path.join(profileDirectory, 'node_modules'));
    assert.ok(
      entries.some((entry) => entry.startsWith('dsh-plugin-space.cospace-debug-backup-')),
      `expected a backup in ${entries.join(', ')}`,
    );
    assert.equal(await realpath(installedDirectory), build);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('dev watcher refuses to link a missing build', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cospace-dev-dsh-'));
  try {
    const profileDirectory = path.join(home, 'profiles', 'web');
    await mkdir(profileDirectory, { recursive: true });
    await writeFile(
      path.join(profileDirectory, 'package.json'),
      `${JSON.stringify(
        { name: 'dsh-profile-web', private: true, dsh: { profile: { bundles: [] } } },
        null,
        2,
      )}\n`,
    );
    assert.equal(
      await linkLocalBuild(
        { name: 'web', directory: profileDirectory },
        path.join(home, 'missing-dist'),
      ),
      false,
    );
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test(
  'DSH snapshot modules must resolve inside the snapshot instead of the source checkout',
  { skip: !['linux', 'darwin'].includes(process.platform) },
  async (t) => {
    const { verifySnapshotModules } = await import('../scripts/dsh-acceptance.mts');
    const base = await mkdtemp(path.join(os.tmpdir(), 'cospace-dsh-modules-'));
    t.after(() => rm(base, { recursive: true, force: true }));
    const build = path.join(base, 'build');
    const source = path.join(base, 'source');
    await mkdir(path.join(build, 'packages/id'), { recursive: true });
    await mkdir(path.join(build, 'node_modules', '@cospace'), { recursive: true });
    await mkdir(source, { recursive: true });
    await writeFile(
      path.join(build, 'package-lock.json'),
      JSON.stringify({ packages: { '': { workspaces: ['packages/id'] } } }),
    );
    await writeFile(
      path.join(build, 'packages/id/package.json'),
      JSON.stringify({ name: '@cospace/id', version: '0.0.0' }),
    );
    const link = path.join(build, 'node_modules/@cospace/id');
    await symlink(source, link, 'dir');
    assert.throws(() => verifySnapshotModules(build), /snapshot_module_mismatch/);
    await rm(link);
    await symlink('../../packages/id', link, 'dir');
    assert.doesNotThrow(() => verifySnapshotModules(build));
    await rm(link);
    assert.throws(() => verifySnapshotModules(build), /snapshot_module_mismatch/);
  },
);

test(
  'DSH snapshot build inputs validate the metafiles from the actual build',
  { skip: !['linux', 'darwin'].includes(process.platform) },
  async (t) => {
    const { verifySnapshotBuildInputs } = await import('../scripts/dsh-acceptance.mts');
    const base = await mkdtemp(path.join(os.tmpdir(), 'cospace-dsh-inputs-'));
    t.after(() => rm(base, { recursive: true, force: true }));
    const build = path.join(base, 'build');
    const metafiles = path.join(base, 'metafiles');
    const outside = path.join(base, 'outside/tool');
    await mkdir(path.join(build, 'adapters/dsh/client'), { recursive: true });
    await mkdir(path.join(build, 'node_modules'), { recursive: true });
    await mkdir(metafiles, { recursive: true });
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(build, 'adapters/dsh/index.ts'), 'export const server = 1;\n');
    await writeFile(
      path.join(build, 'adapters/dsh/client/index.tsx'),
      'export const client = 1;\n',
    );
    const clientMeta = { inputs: { 'adapters/dsh/client/index.tsx': {} } };
    const serverMeta = { inputs: { 'adapters/dsh/index.ts': {} } };
    await writeFile(path.join(metafiles, 'client.json'), JSON.stringify(clientMeta));
    await writeFile(path.join(metafiles, 'server.json'), JSON.stringify(serverMeta));
    assert.doesNotThrow(() => verifySnapshotBuildInputs(build, metafiles));

    await writeFile(path.join(outside, 'index.js'), 'export const outside = 1;\n');
    await symlink(outside, path.join(build, 'node_modules/outside-tool'), 'dir');
    await writeFile(
      path.join(metafiles, 'server.json'),
      JSON.stringify({
        inputs: { ...serverMeta.inputs, 'node_modules/outside-tool/index.js': {} },
      }),
    );
    assert.throws(() => verifySnapshotBuildInputs(build, metafiles), /snapshot_inputs_unsafe/);
    await writeFile(path.join(metafiles, 'server.json'), '{}');
    assert.throws(() => verifySnapshotBuildInputs(build, metafiles), /snapshot_inputs_unsafe/);
  },
);

test(
  'DSH acceptance rejects a snapshot fallback to workspace dependencies and cleans up for retry',
  { skip: !['linux', 'darwin'].includes(process.platform) },
  async (t) => {
    const { spawnSync } = await import('node:child_process');
    const { dshAcceptance } = await import('../scripts/dsh-acceptance.mts');
    const base = await mkdtemp(path.join(os.tmpdir(), 'cospace-dsh-fallback-'));
    t.after(() => rm(base, { recursive: true, force: true }));
    const host = path.join(base, 'host');
    const bin = path.join(base, 'bin');
    await mkdir(path.join(host, 'apps/cli/src'), { recursive: true });
    await mkdir(path.join(host, 'node_modules/tsx'), { recursive: true });
    await mkdir(bin, { recursive: true });
    await writeFile(path.join(host, 'apps/cli/src/bin.ts'), '');
    await writeFile(
      path.join(host, 'apps/cli/package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0' }),
    );
    const npm = path.join(bin, 'npm');
    await writeFile(
      npm,
      '#!/bin/sh\nif [ "$1" = "ci" ]; then\n  mkdir -p node_modules/@cospace\n  exit 0\nfi\nexit 1\n',
      { mode: 0o755 },
    );
    const head = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' });
    assert.equal(head.status, 0);
    const sha = head.stdout.trim();
    const environment = {
      ...process.env,
      PATH: bin + path.delimiter + process.env.PATH,
      COSPACE_DSH_INSTALL: host,
    };
    const dir = path.join(base, 'run');
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await dshAcceptance(dir, sha, environment);
      assert.equal(result.status, 'blocked');
      assert.equal(result.reason, 'snapshot_module_mismatch');
      await assert.rejects(() => readFile(path.join(dir + '.dsh', 'owner')));
    }
  },
);

test(
  'DSH acceptance is isolated, rejects missing sources and refuses an unrelated revision',
  { skip: !['linux', 'darwin'].includes(process.platform) },
  async (t) => {
    const { spawnSync } = await import('node:child_process');
    const dir = await mkdtemp(path.join(os.tmpdir(), 'cospace-source-'));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const check = () =>
      spawnSync(
        process.execPath,
        ['scripts/acceptance.mts', 'dsh', '184', '0'.repeat(40), 'preflight'],
        { env: { ...process.env, COSPACE_DSH_INSTALL: dir }, encoding: 'utf8', timeout: 10000 },
      );
    const absent = check();
    assert.equal(absent.status, 1);
    assert.match(absent.stdout, /missing_dsh_source/);
    await mkdir(path.join(dir, 'apps/cli/src'), { recursive: true });
    await mkdir(path.join(dir, 'node_modules/tsx'), { recursive: true });
    await writeFile(path.join(dir, 'apps/cli/src/bin.ts'), '');
    await writeFile(
      path.join(dir, 'apps/cli/package.json'),
      JSON.stringify({ name: '@deepseek-ai/dsh', version: '0.3.0' }),
    );
    const mismatch = check();
    assert.equal(mismatch.status, 1);
    assert.match(mismatch.stdout, /revision_mismatch/);
    assert.ok(!mismatch.stdout.includes(dir));
  },
);
