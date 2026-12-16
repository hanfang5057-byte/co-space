import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createReleaseManifest,
  parseReleaseTag,
  releaseMigrations,
  releaseTag,
  verifyReleaseAssets,
} from '../scripts/release-manifest.mts';

const root = path.resolve(import.meta.dirname, '..');
const commit = 'a'.repeat(40);
const runUrl = 'https://github.com/example/repo/actions/runs/1';

test('release tags are product-scoped, canonical, and do not adopt legacy prefixes', () => {
  assert.deepEqual(parseReleaseTag('dsh-v0.3.5'), { product: 'dsh', version: '0.3.5' });
  assert.deepEqual(parseReleaseTag('companion-v0.3.8-rc.1'), {
    product: 'companion',
    version: '0.3.8-rc.1',
  });
  assert.equal(releaseTag('extension', '0.1.8'), 'extension-v0.1.8');
  for (const legacy of ['v0.3.4', 'browser-companion-v0.3.7', 'browser-extension-v0.1.7'])
    assert.throws(() => parseReleaseTag(legacy), /Unsupported release tag/);
  assert.throws(() => releaseTag('companion', 'v0.3.8'), /Invalid release version/);
});

test('candidate manifests bind exact assets and the current persisted migration versions', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'cospace-release-manifest-'));
  try {
    const first = path.join(directory, 'artifact.tgz');
    const second = path.join(directory, 'artifact.tgz.sha256');
    writeFileSync(first, 'release bytes');
    writeFileSync(second, 'checksum bytes');
    const manifest = createReleaseManifest({
      root,
      product: 'extension',
      version: '0.1.8',
      commit,
      runUrl,
      files: [first, second],
      verification: ['npm run check'],
    });
    assert.equal(manifest.assets.length, 2);
    assert.equal(manifest.assets[0]!.name, 'artifact.tgz');
    assert.equal(manifest.migrations.indexedDb, 4);
    assert.equal(manifest.migrations.backupDatabase, 3);
    verifyReleaseAssets(manifest, directory, {
      product: 'extension',
      version: '0.1.8',
      tag: 'extension-v0.1.8',
      commit,
    });
    assert.throws(
      () => verifyReleaseAssets(manifest, directory, { commit: 'b'.repeat(40) }),
      /Manifest commit does not match/,
    );
    writeFileSync(first, 'different bytes');
    assert.throws(() => verifyReleaseAssets(manifest, directory), /does not match the candidate/);
    assert.equal(releaseMigrations(root, 'companion').constructor, Object);
    assert.equal(releaseMigrations(root, 'dsh').sqliteSchema, 'sqlite-schema-v4');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a candidate rejects duplicate, empty, and unsafe asset names', () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'cospace-release-invalid-'));
  try {
    const first = path.join(directory, 'same.tgz');
    const empty = path.join(directory, 'empty.tgz');
    const unsafe = path.join(directory, 'bad name.tgz');
    writeFileSync(first, 'one');
    writeFileSync(empty, '');
    writeFileSync(unsafe, 'unsafe');
    const base = {
      root,
      product: 'dsh' as const,
      version: '0.3.5',
      commit,
      runUrl,
      verification: ['checked'],
    };
    assert.throws(
      () => createReleaseManifest({ ...base, files: [first, first] }),
      /must be unique/,
    );
    assert.throws(
      () => createReleaseManifest({ ...base, files: [empty] }),
      /non-empty regular file/,
    );
    assert.throws(
      () => createReleaseManifest({ ...base, files: [unsafe] }),
      /Unsafe release asset name/,
    );
    assert.throws(() => createReleaseManifest({ ...base, files: [] }), /at least one asset/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
