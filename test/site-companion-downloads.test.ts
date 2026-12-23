import { generateKeyPairSync, sign } from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildCompanionAssets,
  COMPANION_PLATFORMS,
  COMPANION_SKILL_NAME,
  COMPANION_SKILL_PATH,
} from '../scripts/build-companion-assets.mts';

test('the site release requires a complete Companion tree and preserves the last output on failure', async (t) => {
  const root = path.resolve(import.meta.dirname, '..');
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'cospace-site-build-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  for (const relative of [
    'package.json',
    'tsconfig.json',
    'scripts',
    'apps/site',
    'packages/brand',
    'assets',
    'install',
    'release/npm-version.json',
    'release/browser-extension-version.json',
  ]) {
    const destination = path.join(fixture, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await cp(path.join(root, relative), destination, {
      recursive: true,
      filter: (source) => !['dist', 'downloads'].includes(path.basename(source)),
    });
  }
  await symlink(path.join(root, 'node_modules'), path.join(fixture, 'node_modules'), 'junction');

  const downloads = path.join(fixture, 'apps/site/downloads/browser-companion');
  const output = path.join(fixture, 'apps/site/dist');
  const previousPage = path.join(output, 'index.html');
  const previous = 'Previous successful site build';
  await mkdir(output, { recursive: true });
  await writeFile(previousPage, previous);

  let trustedKey = generateKeyPairSync('ed25519')
    .publicKey.export({ format: 'der', type: 'spki' })
    .subarray(-32)
    .toString('hex');
  const build = (release = true) =>
    spawnSync(
      process.execPath,
      [
        'scripts/build-site.mts',
        '--offline',
        ...(release ? ['--require-companion-downloads'] : []),
      ],
      {
        cwd: fixture,
        env: {
          ...process.env,
          COSPACE_SITE_COMMIT: 'a'.repeat(40),
          COSPACE_UPDATE_PUBLIC_KEY_HEX: trustedKey,
        },
        encoding: 'utf8',
        timeout: 30_000,
      },
    );
  const expectFailure = async (missing: RegExp, release = true) => {
    const result = build(release);
    assert.ifError(result.error);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, missing);
    assert.equal(await readFile(previousPage, 'utf8'), previous);
  };

  await expectFailure(/Companion downloads are missing/);
  const preview = build(false);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /install page shows the pending state/);
  await writeFile(previousPage, previous);
  const sourceBefore = await readFile(path.join(fixture, 'apps/site/Site.tsx'), 'utf8');
  const refusedOutput = spawnSync(
    process.execPath,
    [
      'scripts/build-site.mts',
      '--offline',
      '--skip-companion-downloads',
      '--output',
      path.join(fixture, 'apps/site'),
    ],
    {
      cwd: fixture,
      env: {
        ...process.env,
        COSPACE_SITE_COMMIT: 'a'.repeat(40),
        COSPACE_UPDATE_PUBLIC_KEY_HEX: trustedKey,
      },
      encoding: 'utf8',
      timeout: 30_000,
    },
  );
  assert.equal(refusedOutput.status, 1);
  assert.match(refusedOutput.stderr, /empty staging directory/u);
  assert.equal(await readFile(path.join(fixture, 'apps/site/Site.tsx'), 'utf8'), sourceBefore);

  const incompleteDownloads = path.join(downloads, 'browser-companion');
  await mkdir(incompleteDownloads, { recursive: true });
  await writeFile(path.join(incompleteDownloads, 'latest.txt'), '0.3.5\n');
  const skipped = spawnSync(
    process.execPath,
    ['scripts/build-site.mts', '--offline', '--skip-companion-downloads'],
    {
      cwd: fixture,
      env: {
        ...process.env,
        COSPACE_SITE_COMMIT: 'a'.repeat(40),
        COSPACE_UPDATE_PUBLIC_KEY_HEX: trustedKey,
      },
      encoding: 'utf8',
      timeout: 30_000,
    },
  );
  assert.ifError(skipped.error);
  assert.equal(skipped.status, 0, skipped.stdout + skipped.stderr);
  assert.match(skipped.stdout, /install page shows the pending state/);
  await writeFile(previousPage, previous);
  const conflicting = spawnSync(
    process.execPath,
    [
      'scripts/build-site.mts',
      '--offline',
      '--require-companion-downloads',
      '--skip-companion-downloads',
    ],
    {
      cwd: fixture,
      env: {
        ...process.env,
        COSPACE_SITE_COMMIT: 'a'.repeat(40),
        COSPACE_UPDATE_PUBLIC_KEY_HEX: trustedKey,
      },
      encoding: 'utf8',
      timeout: 30_000,
    },
  );
  assert.equal(conflicting.status, 1);
  assert.match(conflicting.stderr, /cannot be combined/);
  await rm(incompleteDownloads, { recursive: true, force: true });

  const input = path.join(fixture, 'binaries');
  const skills = path.join(fixture, 'skills');
  for (const { os, arch, binary } of COMPANION_PLATFORMS) {
    const directory = path.join(input, `${os}-${arch}`);
    await mkdir(directory, { recursive: true });
    await writeFile(path.join(directory, binary), `fixture binary for ${os}-${arch}`);
  }
  await mkdir(path.join(skills, COMPANION_SKILL_NAME), { recursive: true });
  await writeFile(path.join(skills, COMPANION_SKILL_NAME, 'SKILL.md'), '# Fixture skill\n');
  const earlier = await buildCompanionAssets({
    input,
    skills,
    output: downloads,
    version: '1.2.2',
  });
  const current = await buildCompanionAssets({
    input,
    skills,
    output: downloads,
    version: '1.2.3',
  });
  const archive = current.manifest.assets[0]?.file;
  assert.ok(archive);
  const missingFiles = [
    { file: 'latest.txt', error: /latest\.txt is missing/ },
    { file: `1.2.3/${archive}.sha256`, error: /\.tar\.gz\.sha256 is missing/ },
    { file: `1.2.3/${COMPANION_SKILL_PATH}`, error: /SKILL\.md is missing/ },
    { file: `1.2.3/${COMPANION_SKILL_PATH}.sha256`, error: /SKILL\.md\.sha256 is missing/ },
  ];
  for (const { file, error } of missingFiles) {
    const original = path.join(downloads, file);
    const parked = path.join(fixture, 'missing-file');
    await rename(original, parked);
    try {
      await expectFailure(error);
      if (file.endsWith('SKILL.md')) await expectFailure(error, false);
    } finally {
      await rename(parked, original);
    }
  }

  const checksum = path.join(current.directory, `${archive}.sha256`);
  const checksumBytes = await readFile(checksum);
  await writeFile(checksum, 'corrupt checksum\n');
  await expectFailure(/\.sha256 must be/);
  await writeFile(checksum, checksumBytes);

  const manifestPath = path.join(current.directory, 'manifest.json');
  const manifestBytes = await readFile(manifestPath);
  await writeFile(
    manifestPath,
    JSON.stringify({ ...current.manifest, assets: current.manifest.assets.slice(1) }),
  );
  await expectFailure(/manifest\.json: does not list cospace-companion-darwin-arm64/);
  await writeFile(manifestPath, manifestBytes);

  await expectFailure(/manifest.sig/);
  const key = generateKeyPairSync('ed25519');
  const signature = path.join(current.directory, 'manifest.sig');
  await writeFile(signature, sign(null, manifestBytes, key.privateKey));
  await expectFailure(/invalid installer signature/);
  // Simulate rotating the root in a separately trusted checkout.
  trustedKey = key.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32).toString('hex');
  await writeFile(manifestPath, Buffer.concat([manifestBytes, Buffer.from(' ')]));
  await expectFailure(/invalid installer signature/);
  await writeFile(manifestPath, manifestBytes);
  const updateMetadata = [
    path.join(downloads, 'update.json'),
    path.join(current.directory, 'update.json'),
  ];
  for (const file of updateMetadata) await writeFile(file, '{}');
  await expectFailure(/update\.sig is missing for signed Companion updates/);
  for (const file of updateMetadata) await rm(file);

  const built = build();
  assert.ifError(built.error);
  assert.equal(built.status, 0, built.stdout + built.stderr);
  assert.match(built.stdout, /Copied Companion 1\.2\.3 downloads \(5 platform\(s\)\)/);
  for (const name of ['install.sh', 'install.ps1']) {
    const script = await readFile(path.join(output, 'install', name), 'utf8');
    for (const asset of current.manifest.assets)
      assert.ok(
        script.includes(
          ['1.2.3', asset.file, asset.sha256, current.manifest.skills[0]?.sha256].join('|'),
        ),
      );
  }
  const published = path.join(output, 'downloads/browser-companion');
  for (const relative of [
    'latest.json',
    'latest.txt',
    '1.2.3/manifest.json',
    ...current.manifest.assets.flatMap(({ file }) => [`1.2.3/${file}`, `1.2.3/${file}.sha256`]),
    `1.2.3/${COMPANION_SKILL_PATH}`,
    `1.2.3/${COMPANION_SKILL_PATH}.sha256`,
    `${earlier.version}/${archive}`,
  ]) {
    assert.deepEqual(
      await readFile(path.join(published, relative)),
      await readFile(path.join(downloads, relative)),
      relative,
    );
  }

  await writeFile(
    path.join(fixture, 'release/npm-version.json'),
    `${JSON.stringify({ version: '9.9.9' }, null, 2)}\n`,
  );
  const fakeBin = path.join(fixture, 'fake-bin');
  await mkdir(fakeBin, { recursive: true });
  await writeFile(path.join(fakeBin, 'npm'), "#!/bin/sh\nprintf '8.8.8\\n'\n");
  await chmod(path.join(fakeBin, 'npm'), 0o755);
  await writeFile(path.join(fakeBin, 'npm.cmd'), '@echo off\r\necho 8.8.8\r\n');
  const releaseBuild = spawnSync(
    process.execPath,
    ['scripts/build-site.mts', '--require-companion-downloads'],
    {
      cwd: fixture,
      env: {
        ...process.env,
        PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}`,
        COSPACE_SITE_COMMIT: 'a'.repeat(40),
        COSPACE_UPDATE_PUBLIC_KEY_HEX: trustedKey,
      },
      encoding: 'utf8',
      timeout: 30_000,
    },
  );
  assert.ifError(releaseBuild.error);
  assert.equal(releaseBuild.status, 0, releaseBuild.stdout + releaseBuild.stderr);
  assert.match(releaseBuild.stdout, /DSH install command pinned to 8\.8\.8/u);
  const releaseHtml = await readFile(path.join(output, 'index.html'), 'utf8');
  assert.match(releaseHtml, /dsh-plugin-space@8\.8\.8/u);
  assert.doesNotMatch(releaseHtml, /dsh-plugin-space@9\.9\.9/u);
});

test('the install cards stretch to a shared row height', async () => {
  const root = path.resolve(import.meta.dirname, '..');
  const css = await readFile(path.join(root, 'apps/site/styles.css'), 'utf8');
  const block = /\.install__grid\s*\{([^}]*)\}/u.exec(css)?.[1];
  assert.ok(block, 'styles.css must define .install__grid');
  assert.match(block, /align-items:\s*stretch/u);
  assert.doesNotMatch(block, /align-items:\s*(?:start|flex-start)/u);
});
