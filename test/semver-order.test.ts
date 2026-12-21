import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareVersions, parseVersion } from '../scripts/compare-semver.mts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts/compare-semver.mts');

const run = (candidate: string, current: string) => {
  try {
    execFileSync(process.execPath, [script, candidate, current], { stdio: 'pipe' });
    return 0;
  } catch (error) {
    return typeof error === 'object' &&
      error !== null &&
      'status' in error &&
      typeof error.status === 'number'
      ? error.status
      : -1;
  }
};

test('a release outranks its own prerelease', () => {
  // The regression that blocked promoting the legacy server from 0.2.3-rc.1 to
  // 0.2.3: `sort -V` ordered the prerelease last.
  assert.equal(compareVersions('0.2.3', '0.2.3-rc.1'), 1);
  assert.equal(compareVersions('0.2.3-rc.1', '0.2.3'), -1);
});

test('compares prerelease identifiers per SemVer precedence', () => {
  assert.equal(compareVersions('1.0.0-alpha', '1.0.0-alpha.1'), -1);
  assert.equal(compareVersions('1.0.0-alpha.1', '1.0.0-alpha.beta'), -1);
  assert.equal(compareVersions('1.0.0-beta.11', '1.0.0-beta.2'), 1);
  assert.equal(compareVersions('1.0.0-rc.2', '1.0.0-rc.1'), 1);
});

test('compares core numbers numerically, not lexically', () => {
  assert.equal(compareVersions('0.2.10', '0.2.9'), 1);
  assert.equal(compareVersions('0.10.0', '0.9.0'), 1);
  assert.equal(compareVersions('2.0.0', '10.0.0'), -1);
});

test('treats equal versions as equal and ignores build metadata', () => {
  assert.equal(compareVersions('0.2.3', '0.2.3'), 0);
  assert.equal(compareVersions('0.2.3+build.7', '0.2.3+build.9'), 0);
});

test('rejects input that is not SemVer 2.0.0', () => {
  assert.throws(() => parseVersion('v0.2.3'), /not a SemVer/);
  assert.throws(() => parseVersion('0.2'), /not a SemVer/);
  assert.throws(() => parseVersion('01.2.3'), /not a SemVer/);
  assert.throws(() => parseVersion(''), /not a SemVer/);
});

test('rejects numeric prerelease leading zeroes and compares large identifiers exactly', () => {
  assert.throws(() => parseVersion('1.0.0-rc.01'), /leading zeroes/);
  assert.throws(() => parseVersion('1.0.0-01'), /leading zeroes/);
  assert.equal(parseVersion('1.0.0-rc.0').prerelease[1], '0');
  assert.equal(parseVersion('1.0.0-rc.01a').prerelease[1], '01a');
  assert.equal(parseVersion('1.0.0+build.001').prerelease.length, 0);
  assert.equal(compareVersions('1.0.0-rc.9007199254740992', '1.0.0-rc.9007199254740993'), -1);
  assert.equal(compareVersions('1.0.0-rc.9007199254740993', '1.0.0-rc.9007199254740992'), 1);
  assert.equal(
    compareVersions('1.0.0-rc.99999999999999999999', '1.0.0-rc.100000000000000000000'),
    -1,
  );
  assert.equal(compareVersions('1.0.0-rc.0001a', '1.0.0-rc.1'), 1);
  assert.equal(run('1.0.0-rc.01', '1.0.0'), 2);
  assert.equal(run('1.0.0-rc.9007199254740993', '1.0.0-rc.9007199254740992'), 0);
  assert.equal(run('1.0.0-rc.9007199254740992', '1.0.0-rc.9007199254740993'), 1);
});

test('a release build can pin the embedded DSH client version', () => {
  const value = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      "import('./scripts/local-build-version.mts').then(({localBuildVersion}) => process.stdout.write(localBuildVersion))",
    ],
    {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, COSPACE_BUILD_VERSION: '0.3.0-rc.2' },
    },
  );
  assert.equal(value, '0.3.0-rc.2');
});

test('the CLI reports whether a tag move is forwards', () => {
  assert.equal(run('0.2.3', '0.2.3-rc.1'), 0, 'promoting an RC to its release is forwards');
  assert.equal(run('0.2.3', '0.2.0'), 0);
  assert.equal(run('0.2.3', '0.2.3'), 0);
  assert.equal(run('0.2.0', '0.2.3'), 1, 'moving the tag backwards is refused');
  assert.equal(run('0.2.3-rc.1', '0.2.3'), 1);
  assert.equal(run('not-a-version', '0.2.3'), 2);
});

test('the DSH tag publisher verifies the prepared candidate without rebuilding or tagging', () => {
  const text = readFileSync(path.join(root, '.github/workflows', 'publish-dsh.yml'), 'utf8');
  assert.doesNotMatch(text, /sort -V/);
  assert.match(text, /scripts\/npm-release\.mts prepare/);
  assert.match(text, /scripts\/npm-release\.mts verify/);
  assert.match(text, /contents: write/);
  assert.match(text, /npm publish "\$NPM_TARBALL"/);
  assert.match(text, /tags:\s*\n\s*- 'dsh-v\*'/);
  assert.match(text, /release-manifest\.mts parse-tag/);
  assert.match(text, /release-manifest\.mts verify/);
  assert.match(text, /verify-release-provenance\.mts/);
  assert.doesNotMatch(text, /npm ci|npm run pack:dsh|git tag -a|gh release create/);
  assert.doesNotMatch(text, /release\/npm-version\.json'\s*$/m);
});
