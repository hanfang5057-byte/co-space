import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { resolveDataHome, resolveDevelopmentDataHome, resolveRuntimeHome } from '../packages/local-runtime/src/paths.js';
import { resolveDshDataHome } from '../adapters/dsh/server/local-server-client.js';

test('agent profiles isolate data and runtime paths with stable identifiers', () => {
  const env = { HOME: path.join(tmpdir(), 'cospace-agent-home') };
  const workbuddy = resolveDataHome(env);
  const other = resolveDataHome({ ...env, COSPACE_AGENT: 'claude-code' });
  const dsh = resolveDshDataHome({ env, workspaceDebug: false });
  assert.equal(workbuddy, path.join(env.HOME, '.cospace', 'agents', 'workbuddy'));
  assert.equal(dsh, path.join(env.HOME, '.cospace', 'agents', 'dsh'));
  assert.notEqual(workbuddy, other);
  const overridden = { ...env, COSPACE_WEB_HOME: path.join(env.HOME, 'custom') };
  assert.equal(resolveDataHome(overridden), path.join(env.HOME, 'custom', 'workbuddy'));
  assert.equal(resolveDshDataHome({ env: overridden, workspaceDebug: false }), path.join(env.HOME, 'custom', 'dsh'));
  assert.notEqual(resolveRuntimeHome({ dataHome: workbuddy, env }), resolveRuntimeHome({ dataHome: dsh, env }));
  for (const agent of ['', '../dsh', 'WorkBuddy', 'a/b', 'a'.repeat(65)]) {
    assert.throws(() => resolveDataHome({ ...env, COSPACE_AGENT: agent }), { code: 'INVALID_INPUT' });
  }
});

test('a configured data home must be an absolute path', () => {
  // An unset variable is the ordinary npx/DSH launch and keeps the default.
  assert.ok(path.isAbsolute(resolveDataHome({})));
  assert.ok(path.isAbsolute(resolveDevelopmentDataHome({})));
  for (const value of ['', '   ', './data', '../data', '~/cospace', 'relative/home']) {
    assert.throws(() => resolveDataHome({ COSPACE_WEB_HOME: value }), error => error.code === 'INVALID_INPUT', `COSPACE_WEB_HOME=${JSON.stringify(value)}`);
    assert.throws(() => resolveDevelopmentDataHome({ COSPACE_DEV_HOME: value }), error => error.code === 'INVALID_INPUT', `COSPACE_DEV_HOME=${JSON.stringify(value)}`);
  }
  // The profile is derived from the data home, so a relative value cannot be
  // allowed to depend on the caller's working directory either.
  assert.throws(() => resolveRuntimeHome({ dataHome: 'relative/runtime' }), error => error.code === 'INVALID_INPUT');
});

test('runtime home stays stable when a symlinked data home is created', { skip: process.platform === 'win32' }, () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-runtime-path-'));
  const alias = path.join(root, 'alias');
  const dataHome = path.join(alias, 'profile', 'webapp');
  try {
    symlinkSync(root, alias, 'dir');
    const beforeCreation = resolveRuntimeHome({ dataHome });
    mkdirSync(dataHome, { recursive: true });
    const afterCreation = resolveRuntimeHome({ dataHome });
    const canonical = resolveRuntimeHome({ dataHome: realpathSync.native(dataHome) });
    assert.equal(beforeCreation, afterCreation);
    assert.equal(afterCreation, canonical);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the runtime home honors the passed env on every platform', () => {
  const env = { HOME: '/smoke-home', LOCALAPPDATA: 'C:\\smoke-home', XDG_DATA_HOME: '/smoke-home' };
  const darwin = resolveRuntimeHome({ dataHome: '/data/webapp', env, platform: 'darwin' });
  assert.ok(darwin.startsWith('/smoke-home/Library/Application Support/CoSpace/local-server/profiles/'), darwin);
  assert.ok(resolveRuntimeHome({ dataHome: 'D:/data/webapp', env, platform: 'win32' }).startsWith('C:\\smoke-home'));
  assert.ok(resolveRuntimeHome({ dataHome: '/data/webapp', env, platform: 'linux' }).startsWith('/smoke-home/CoSpace'));
});
