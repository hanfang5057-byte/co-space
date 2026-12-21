import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  parseReleaseTagArgs,
  tagMessage,
  verifyCandidateDirectory,
} from '../scripts/release-tag.mts';

const commit = 'a'.repeat(40);
const asset = Buffer.from('release-asset');
const sha256 = createHash('sha256').update(asset).digest('hex');
const manifest = {
  schema: 1,
  product: 'extension',
  version: '0.1.9',
  tag: 'extension-v0.1.9',
  commit,
  runUrl: 'https://github.com/hanfang5057-byte/co-space/actions/runs/1',
  assets: [{ name: 'cospace-browser-extension-v0.1.9.zip', sha256, bytes: asset.length }],
  verification: ['Rust Companion end-to-end extension acceptance'],
  migrations: { indexedDb: 4, backupDatabase: 3, backupFormat: 1 },
} as const;

const fixture = (t: { after: (fn: () => void) => void }, mutate?: (directory: string) => void) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'release-tag-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(
    path.join(directory, 'release-candidate.json'),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
  writeFileSync(path.join(directory, manifest.assets[0].name), asset);
  mutate?.(directory);
  return directory;
};

test('release tag arguments accept a product, optional version and explicit push flag', () => {
  assert.deepEqual(parseReleaseTagArgs(['dsh']), {
    product: 'dsh',
    push: false,
  });
  assert.deepEqual(parseReleaseTagArgs(['extension', '0.1.9', '--push']), {
    product: 'extension',
    version: '0.1.9',
    push: true,
  });
  assert.throws(() => parseReleaseTagArgs([]), /Usage:/);
  assert.throws(() => parseReleaseTagArgs(['unknown']), /Unknown release product/);
  assert.throws(() => parseReleaseTagArgs(['dsh', 'latest']), /Invalid release version/);
  assert.throws(() => parseReleaseTagArgs(['dsh', '0.3.6', '--force']), /Unknown option/);
  assert.throws(() => parseReleaseTagArgs(['dsh', '0.3.6', 'extra']), /Usage:/);
});

test('candidate verification checks the manifest, exact files and expected draft identity', (t) => {
  const directory = fixture(t);
  const expected = {
    product: 'extension' as const,
    version: '0.1.9',
    tag: 'extension-v0.1.9',
    commit,
  };
  assert.equal(verifyCandidateDirectory(directory, expected).commit, commit);
  assert.throws(
    () => verifyCandidateDirectory(directory, { ...expected, commit: 'b'.repeat(40) }),
    /Manifest commit does not match/,
  );
  assert.throws(
    () => verifyCandidateDirectory(directory, { ...expected, version: '0.1.10' }),
    /Manifest version does not match/,
  );

  const extra = fixture(t, (dir) => writeFileSync(path.join(dir, 'extra.txt'), 'unexpected'));
  assert.throws(() => verifyCandidateDirectory(extra, expected), /unexpected candidate file/);

  const wrongBytes = fixture(t, (dir) =>
    writeFileSync(path.join(dir, manifest.assets[0].name), 'tampered'),
  );
  assert.throws(
    () => verifyCandidateDirectory(wrongBytes, expected),
    /does not match the candidate manifest/,
  );
});

test('annotated tag messages identify the product and version', () => {
  assert.equal(tagMessage('dsh', '0.3.6'), 'DSH plugin 0.3.6');
  assert.equal(tagMessage('companion', '0.3.8'), 'CoSpace Companion 0.3.8');
  assert.equal(tagMessage('extension', '0.1.9'), 'CoSpace Browser Extension 0.1.9');
});
