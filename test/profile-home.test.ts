import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { describeDataHome, resolveDataHome } from '../packages/profile/index.ts';

const environment = (extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  HOME: '/home/person',
  ...extra,
});

test('the default profile is resolved from HOME and reported as the default source', () => {
  const resolved = resolveDataHome('dsh', { env: environment() });
  assert.equal(resolved.directory, path.join('/home/person', '.cospace', 'agents', 'dsh'));
  assert.equal(resolved.source, 'default');
  assert.equal(resolved.overridden, false);
});

test('an environment override is reported together with the variable that won', () => {
  const resolved = resolveDataHome('dsh', {
    env: environment({ COSPACE_WEB_HOME: '/tmp/rollback-profile' }),
  });
  assert.equal(resolved.directory, path.resolve('/tmp/rollback-profile'));
  assert.equal(resolved.source, 'env:COSPACE_WEB_HOME');
  assert.equal(resolved.overridden, true);
});

test('an explicit home beats the environment and is reported as configuration', () => {
  const resolved = resolveDataHome('dsh', {
    home: '/srv/profiles/dsh',
    env: environment({ COSPACE_WEB_HOME: '/tmp/elsewhere' }),
  });
  assert.equal(resolved.directory, path.resolve('/srv/profiles/dsh'));
  assert.equal(resolved.source, 'config');
  assert.equal(resolved.overridden, true);
});

test('a development profile uses the temporary root without claiming an override', () => {
  const resolved = resolveDataHome('dsh', {
    development: true,
    env: environment({ COSPACE_DEV_HOME: '/tmp/dev-profile' }),
  });
  assert.equal(resolved.directory, path.resolve('/tmp/dev-profile'));
  assert.equal(resolved.source, 'env:COSPACE_DEV_HOME');
});

test('a relative or shell-expanded override is still rejected', () => {
  for (const value of ['relative/profile', '~/profile', ' profile']) {
    assert.throws(
      () => resolveDataHome('dsh', { env: environment({ COSPACE_WEB_HOME: value }) }),
      (error: unknown) =>
        error !== null &&
        typeof error === 'object' &&
        'code' in error &&
        error.code === 'INVALID_INPUT',
      value,
    );
  }
});

test('an override outside the home directory is flagged without recording the path', () => {
  const resolved = resolveDataHome('dsh', {
    env: environment({ COSPACE_WEB_HOME: '/tmp/cospace-rollback-verify/web' }),
  });
  const summary = describeDataHome(resolved, { env: environment(), exists: () => true });
  assert.equal(summary.source, 'env:COSPACE_WEB_HOME');
  assert.equal(summary.overridden, true);
  assert.equal(summary.outsideHome, true);
  assert.equal(summary.exists, true);
  assert.match(summary.profileId, /^[0-9a-f]{16}$/);
  assert.ok(
    !JSON.stringify(summary).includes('/tmp'),
    'the summary must not carry the directory itself',
  );
});

test('the default profile sits inside home and a missing directory is reported', () => {
  const resolved = resolveDataHome('dsh', { env: environment() });
  const summary = describeDataHome(resolved, { env: environment(), exists: () => false });
  assert.equal(summary.outsideHome, false);
  assert.equal(summary.overridden, false);
  assert.equal(summary.exists, false);
});

test('the same directory produces the same fingerprint across calls', () => {
  const a = describeDataHome(resolveDataHome('dsh', { env: environment() }), {
    env: environment(),
  });
  const b = describeDataHome(resolveDataHome('dsh', { env: environment() }), {
    env: environment(),
  });
  assert.equal(a.profileId, b.profileId);
  const other = describeDataHome(
    resolveDataHome('dsh', { env: environment({ COSPACE_WEB_HOME: '/tmp/other' }) }),
    { env: environment() },
  );
  assert.notEqual(a.profileId, other.profileId);
});
