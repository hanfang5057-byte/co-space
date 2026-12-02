import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startLocalService } from '../packages/local-runtime/src/service.js';
import { endpointFile, resolveRuntimeHome } from '../packages/local-runtime/src/paths.js';
import { ensureLocalDaemon, installRuntimeVersion, stopLocalDaemon } from '../packages/local-runtime/src/manager.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('Local Server daemon idle lifecycle preserves active MCP sessions and closes after their last session', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-daemon-idle-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = path.join(root, 'runtime');
  const versionHome = path.join(root, 'version');
  await mkdir(path.join(versionHome, 'web'), { recursive: true });
  await writeFile(path.join(versionHome, 'web', 'index.html'), '<html><!--COSPACE_TOKEN--></html>');
  const daemon = await startLocalService({ dataHome, runtimeHome, versionHome, daemonIdleTimeoutMs: 80, mcpSessionTtlMs: 500, uiSessionTtlMs: 500, sessionSweepIntervalMs: 20 });
  const sessionId = 'test-session-123456';
  const session = action => fetch(`${daemon.url}__cospace/mcp/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': daemon.rpcToken },
    body: JSON.stringify({ action, id: sessionId }),
  });
  try {
    assert.equal((await session('open')).status, 200);
    await wait(110);
    assert.equal((await fetch(`${daemon.url}__cospace/health`)).status, 200);
    assert.equal(JSON.parse(await readFile(endpointFile(runtimeHome), 'utf8')).pid, process.pid);
    const page = await fetch(daemon.url);
    assert.equal(page.status, 200);
    const html = await page.text();
    const token = html.match(/window\.__COSPACE_LOCAL_TOKEN__=("[^"]+")/);
    const uiSession = html.match(/window\.__COSPACE_UI_SESSION_ID__=("[^"]+")/);
    assert.ok(token && uiSession);
    assert.equal((await session('close')).status, 200);
    await wait(110);
    assert.equal((await fetch(`${daemon.url}__cospace/health`)).status, 200, 'open review pages keep the daemon alive');
    const closePage = await fetch(`${daemon.url}__cospace/ui/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cospace-token': JSON.parse(token[1]) },
      body: JSON.stringify({ id: JSON.parse(uiSession[1]), action: 'close' }),
    });
    assert.equal(closePage.status, 200);
    for (let i = 0; i < 40; i++) {
      try { await readFile(endpointFile(runtimeHome)); }
      catch (error) { if (error.code === 'ENOENT') return; throw error; }
      await wait(20);
    }
    assert.fail('daemon endpoint was not removed after the idle timeout');
  } finally {
    await daemon.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('a new package version replaces an idle daemon and refuses to interrupt active MCP sessions', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-version-switch-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = resolveRuntimeHome({ dataHome, env: { HOME: root, XDG_DATA_HOME: path.join(root, 'xdg') }, platform: process.platform });
  const sourceVersionHome = path.resolve('apps/local-server/dist');
  const oldVersionHome = await installRuntimeVersion({ sourceVersionHome, runtimeHome, version: '0.3.0-test.1' });
  let oldDaemon;
  try {
    oldDaemon = await startLocalService({ dataHome, runtimeHome, versionHome: oldVersionHome, version: '0.3.0-test.1', daemonIdleTimeoutMs: 0 });
    const sessionId = 'version-test-session-123456';
    const session = action => fetch(`${oldDaemon.url}__cospace/mcp/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': oldDaemon.rpcToken },
      body: JSON.stringify({ action, id: sessionId }),
    });
    await session('open');
    const page = await fetch(oldDaemon.url);
    const html = await page.text();
    const token = html.match(/window\.__COSPACE_LOCAL_TOKEN__=("[^"]+")/);
    const uiSession = html.match(/window\.__COSPACE_UI_SESSION_ID__=("[^"]+")/);
    assert.ok(token && uiSession);
    const newVersionHome = await installRuntimeVersion({ sourceVersionHome, runtimeHome, version: '0.3.0-test.2' });
    await assert.rejects(ensureLocalDaemon({ dataHome, runtimeHome, versionHome: newVersionHome, version: '0.3.0-test.2' }), error => error.code === 'LOCAL_SERVER_VERSION_MISMATCH');
    assert.equal((await fetch(`${oldDaemon.url}__cospace/health`)).status, 200);
    await session('close');
    await assert.rejects(ensureLocalDaemon({ dataHome, runtimeHome, versionHome: newVersionHome, version: '0.3.0-test.2' }), error => error.code === 'LOCAL_SERVER_VERSION_MISMATCH');
    await fetch(`${oldDaemon.url}__cospace/ui/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cospace-token': JSON.parse(token[1]) },
      body: JSON.stringify({ id: JSON.parse(uiSession[1]), action: 'close' }),
    });
    const upgraded = await ensureLocalDaemon({ dataHome, runtimeHome, versionHome: newVersionHome, version: '0.3.0-test.2' });
    assert.equal(upgraded.version, '0.3.0-test.2');
    assert.equal((await fetch(`http://${upgraded.host}:${upgraded.port}/__cospace/health`)).status, 200);
  } finally {
    await stopLocalDaemon({ dataHome, runtimeHome }).catch(() => {});
    await oldDaemon?.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});
