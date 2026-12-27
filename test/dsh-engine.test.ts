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
 * Oldest DSH release this build supports. The plugin targets the 0.3.0 host
 * line, starting with its first release candidate; older 0.2.x hosts are no
 * longer supported.
 */
const supportedDshFloor = '0.3.0-rc.1';
/**
 * Newest DSH release the plugin has been exercised against. The requirement
 * stays `>=<floor>`, so this records evidence rather than a ceiling; the install
 * surfaces must name the same release.
 */
const verifiedDshUpperBound = '0.4.0-rc.1';

// DSH evaluates `engines.dsh` with semver.satisfies(version, range, { includePrerelease: true }).
const satisfies = (version: string): boolean =>
  range === `>=${supportedDshFloor}` && compareDshVersions(version, supportedDshFloor) >= 0;

test('the DSH engine requirement admits every host from the supported floor onward', () => {
  assert.equal(range, `>=${supportedDshFloor}`);
});

test('the requirement accepts the verified hosts and every later release', () => {
  for (const version of [
    supportedDshFloor,
    '0.3.0-rc.2',
    '0.3.0-rc.3',
    verifiedDshUpperBound,
    '0.3.0',
    '0.3.1',
    '1.0.0',
  ]) {
    assert.equal(satisfies(version), true, `${version} should satisfy ${range}`);
  }
});

test('the requirement rejects hosts older than the 0.3.0 release candidate', () => {
  for (const version of [
    '0.3.0-alpha.1',
    '0.3.0-rc.0',
    '0.2.4',
    '0.2.3',
    '0.2.3-alpha.4',
    '0.2.3-alpha.2',
    '0.2.3-alpha.1',
    '0.2.2',
    '0.2.2-rc.5',
    '0.1.15',
  ]) {
    assert.equal(
      satisfies(version),
      false,
      `${version} predates the supported 0.3.0 host line and must not satisfy ${range}`,
    );
  }
});

const retiredFloors = ['0.2.3-alpha.2', '0.2.3-alpha.1', '0.2.2-rc.5'];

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

test('the release host policy pins the supported floor and verified release', async () => {
  const policy = JSON.parse(await readFile(path.join(root, 'release/dsh-hosts.json'), 'utf8')) as {
    minimum: { version: string };
    current: { version: string };
  };
  assert.equal(policy.minimum.version, supportedDshFloor);
  assert.equal(policy.current.version, verifiedDshUpperBound);
});

test('the Client manifest declares command and input-trigger providers before their UI shells', () => {
  const inject: readonly unknown[] = manifest.dsh?.client?.inject ?? [];
  const indexOf = (name: string) => inject.indexOf(name);
  assert.ok(
    indexOf('@deepseek-ai/dsh-client-input-trigger') >= 0,
    'the Client manifest must depend on the inputTriggers service provider',
  );
  assert.ok(
    indexOf('@deepseek-ai/dsh-client-commands') >= 0,
    'the Client manifest must depend on the CommandUi definition package',
  );
  assert.ok(
    indexOf('@deepseek-ai/dsh-client-ui-input-trigger') >
      indexOf('@deepseek-ai/dsh-client-input-trigger'),
    'the input-trigger service must load before its menu package',
  );
  assert.ok(
    indexOf('@deepseek-ai/dsh-client-ui-commands') > indexOf('@deepseek-ai/dsh-client-commands'),
    'the command definition must load before ui-commands',
  );
});
