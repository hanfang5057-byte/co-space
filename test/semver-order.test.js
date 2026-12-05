import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { compareVersions, parseVersion } from '../scripts/compare-semver.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const script = path.join(root, 'scripts/compare-semver.mjs');

const run = (candidate, current) => {
  try {
    execFileSync(process.execPath, [script, candidate, current], { stdio: 'pipe' });
    return 0;
  } catch (error) {
    return error.status ?? -1;
  }
};

test('a release outranks its own prerelease', () => {
  // The regression that blocked promoting agent-co-space from 0.2.3-rc.1 to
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

test('the CLI reports whether a tag move is forwards', () => {
  assert.equal(run('0.2.3', '0.2.3-rc.1'), 0, 'promoting an RC to its release is forwards');
  assert.equal(run('0.2.3', '0.2.0'), 0);
  assert.equal(run('0.2.3', '0.2.3'), 0);
  assert.equal(run('0.2.0', '0.2.3'), 1, 'moving the tag backwards is refused');
  assert.equal(run('0.2.3-rc.1', '0.2.3'), 1);
  assert.equal(run('not-a-version', '0.2.3'), 2);
});

test('both publish workflows share registry and SemVer release checks', () => {
  for (const workflow of ['publish-dsh.yml', 'publish-local-server.yml']) {
    const text = readFileSync(path.join(root, '.github/workflows', workflow), 'utf8');
    assert.doesNotMatch(text, /sort -V/, `${workflow} must not rely on version sort`);
    assert.match(text, /scripts\/npm-release\.mjs prepare/, `${workflow} must use the shared registry preflight`);
    assert.match(text, /scripts\/npm-release\.mjs verify/, `${workflow} must use the shared registry verification`);
  }
});
