import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareDshVersions } from './support/dsh-version.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(await readFile(path.join(root, 'adapters/dsh/package.json'), 'utf8'));
const range = manifest.engines?.dsh ?? '';
/**
 * Oldest DSH release this build supports. `0.2.3-alpha.1` and earlier have no
 * authenticated route policy or admitted Peer, which the review API relies on,
 * so the floor must never move below this version.
 */
const supportedDshFloor = '0.2.3-alpha.2';
/**
 * Newest DSH release the plugin has been exercised against. The requirement
 * stays `>=<floor>`, so this records evidence rather than a ceiling; the install
 * surfaces must name the same release.
 */
const verifiedDshUpperBound = '0.3.0-rc.1';

// DSH evaluates `engines.dsh` with semver.satisfies(version, range, { includePrerelease: true }).
const satisfies = (version: string): boolean =>
  range === `>=${supportedDshFloor}` && compareDshVersions(version, supportedDshFloor) >= 0;

test('the DSH engine requirement admits every host from the supported floor onward', () => {
  assert.equal(range, `>=${supportedDshFloor}`);
});

test('the requirement accepts the verified hosts and every later release', () => {
  for (const version of [
    '0.2.3-alpha.2',
    '0.2.3-alpha.3',
    '0.2.3-alpha.4',
    '0.2.3',
    '0.2.4-alpha.1',
    '0.2.4',
    verifiedDshUpperBound,
    '0.3.0',
    '1.0.0',
  ]) {
    assert.equal(satisfies(version), true, `${version} should satisfy ${range}`);
  }
});

test('the requirement still rejects hosts older than the security floor', () => {
  for (const version of ['0.2.3-alpha.1', '0.2.2', '0.2.2-rc.5', '0.1.15']) {
    assert.equal(
      satisfies(version),
      false,
      `${version} predates authenticated review routes and must not satisfy ${range}`,
    );
  }
});

const retiredFloors = ['0.2.3-alpha.1', '0.2.2-rc.5'];

test('every install surface advertises the same DSH floor', async () => {
  for (const file of [
    'README.md',
    'README.en.md',
    'adapters/dsh/README.md',
    'apps/site/copy.tsx',
  ]) {
    const text = await readFile(path.join(root, file), 'utf8');
    assert.ok(
      text.includes(supportedDshFloor),
      `${file} must name the DSH floor ${supportedDshFloor}`,
    );
    for (const retired of retiredFloors) {
      assert.doesNotMatch(
        text,
        new RegExp(`${retired}(?:\\s*\\+|\\s+及以上|\\s+or later|\\s+or newer)`),
        `${file} still advertises the retired DSH floor ${retired}`,
      );
    }
  }
});

test('every install surface names the same verified DSH release', async () => {
  for (const file of [
    'README.md',
    'README.en.md',
    'adapters/dsh/README.md',
    'apps/site/copy.tsx',
  ]) {
    const text = await readFile(path.join(root, file), 'utf8');
    assert.ok(
      text.includes(verifiedDshUpperBound),
      `${file} must name the verified DSH release ${verifiedDshUpperBound}`,
    );
  }
});
