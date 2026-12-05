import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startLocalService } from '../packages/local-runtime/src/service.js';
import { endpointFile, LOCAL_PROTOCOL_VERSION, LOCAL_PROTOCOL_VERSION_HEADER, resolveRuntimeHome, secretFile } from '../packages/local-runtime/src/paths.js';
import { ensureLocalDaemon, installRuntimeVersion, installedBuilds, restartLocalService, stopLocalDaemon } from '../packages/local-runtime/src/manager.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('Local Server daemon idle lifecycle preserves active MCP sessions and closes after their last session', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-daemon-idle-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = path.join(root, 'runtime');
  const versionHome = path.join(root, 'version');
  await mkdir(path.join(versionHome, 'web'), { recursive: true });
  await writeFile(path.join(versionHome, 'web', 'index.html'), '<html><!--COSPACE_TOKEN--></html>');
  const daemon = await startLocalService({ dataHome, runtimeHome, versionHome, daemonIdleTimeoutMs: 1_000, sessionSweepIntervalMs: 20 });
  const sessionId = 'test-session-123456';
  const session = action => fetch(`${daemon.url}__cospace/mcp/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': daemon.rpcToken, [LOCAL_PROTOCOL_VERSION_HEADER]: String(LOCAL_PROTOCOL_VERSION) },
    body: JSON.stringify({ action, id: sessionId }),
  });
  try {
    assert.equal((await session('open')).status, 200);
    await wait(1_100);
    assert.equal((await fetch(`${daemon.url}__cospace/health`)).status, 200);
    assert.equal(JSON.parse(await readFile(endpointFile(runtimeHome), 'utf8')).pid, process.pid);
    const page = await fetch(daemon.url);
    assert.equal(page.status, 200);
    const html = await page.text();
    const token = html.match(/window\.__COSPACE_LOCAL_TOKEN__=("[^"]+")/);
    const uiSession = html.match(/window\.__COSPACE_UI_SESSION_ID__=("[^"]+")/);
    assert.ok(token && uiSession);
    assert.equal((await session('close')).status, 200);
    await wait(1_100);
    assert.equal((await fetch(`${daemon.url}__cospace/health`)).status, 200, 'open review pages keep the daemon alive');
    const closePage = await fetch(`${daemon.url}__cospace/ui/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cospace-token': JSON.parse(token[1]) },
      body: JSON.stringify({ id: JSON.parse(uiSession[1]), action: 'close' }),
    });
    assert.equal(closePage.status, 200);
    for (let i = 0; i < 100; i++) {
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

test('legacy release does not schedule an additional shutdown', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-daemon-release-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = path.join(root, 'runtime');
  const versionHome = path.join(root, 'version');
  await mkdir(path.join(versionHome, 'web'), { recursive: true });
  await writeFile(path.join(versionHome, 'web', 'index.html'), '<html><!--COSPACE_TOKEN--></html>');
  // A long idle timeout keeps the short release path observable on its own.
  const daemon = await startLocalService({ dataHome, runtimeHome, versionHome, daemonIdleTimeoutMs: 60_000, releaseGraceMs: 250, sessionSweepIntervalMs: 20 });
  const sessionId = 'release-session-123456';
  const session = action => fetch(`${daemon.url}__cospace/mcp/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': daemon.rpcToken, [LOCAL_PROTOCOL_VERSION_HEADER]: String(LOCAL_PROTOCOL_VERSION) },
    body: JSON.stringify({ action, id: sessionId }),
  });
  const release = () => fetch(`${daemon.url}__cospace/control/release`, {
    method: 'POST',
    headers: { 'x-cospace-rpc-token': daemon.rpcToken },
  });
  try {
    assert.equal((await session('open')).status, 200);
    const busy = await release();
    assert.equal(busy.status, 200);
    const busyBody = await busy.json();
    assert.equal(busyBody.result.released, false, 'release must not schedule a stop while a client is attached');
    assert.equal(busyBody.result.activeMcpClients, 1);
    await wait(500);
    assert.equal((await fetch(`${daemon.url}__cospace/health`)).status, 200, 'the attached client keeps the daemon alive');

    assert.equal((await session('close')).status, 200);
    const idle = await release();
    assert.equal(idle.status, 200);
    const idleBody = await idle.json();
    assert.equal(idleBody.result.released, false);
    assert.equal(idleBody.result.pending, false);
    await wait(300);
    assert.equal((await fetch(`${daemon.url}__cospace/health`)).status, 200);
  } finally {
    await daemon.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('restart refuses to interrupt an attached client and leaves the daemon running', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-daemon-restart-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = path.join(root, 'runtime');
  const versionHome = path.join(root, 'version');
  await mkdir(path.join(versionHome, 'web'), { recursive: true });
  await writeFile(path.join(versionHome, 'web', 'index.html'), '<html></html>');
  const daemon = await startLocalService({ dataHome, runtimeHome, versionHome, daemonIdleTimeoutMs: 0 });
  const sessionId = 'restart-session-123456';
  try {
    assert.equal((await fetch(`${daemon.url}__cospace/mcp/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': daemon.rpcToken, [LOCAL_PROTOCOL_VERSION_HEADER]: String(LOCAL_PROTOCOL_VERSION) },
      body: JSON.stringify({ action: 'open', id: sessionId }),
    })).status, 200);
    const result = await restartLocalService({ dataHome, runtimeHome, version: '0.0.0', sourceVersionHome: versionHome });
    assert.equal(result.restarted, false);
    assert.equal(result.reason, 'ACTIVE_SESSIONS');
    assert.equal(result.activeMcpClients, 1);
    assert.equal((await fetch(`${daemon.url}__cospace/health`)).status, 200, 'the refusal must not stop the service');
  } finally {
    await daemon.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('a newer package version defers replacement while clients are attached, then replaces on idle', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-version-switch-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = resolveRuntimeHome({ dataHome, env: { HOME: root, XDG_DATA_HOME: path.join(root, 'xdg') }, platform: process.platform });
  const sourceVersionHome = path.resolve('apps/local-server/dist');
  const { versionHome: oldVersionHome } = await installRuntimeVersion({ sourceVersionHome, runtimeHome, version: '0.3.0-test.1' });
  let oldDaemon;
  try {
    oldDaemon = await startLocalService({ dataHome, runtimeHome, versionHome: oldVersionHome, version: '0.3.0-test.1', daemonIdleTimeoutMs: 300 });
    const sessionId = 'version-test-session-123456';
    const session = action => fetch(`${oldDaemon.url}__cospace/mcp/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': oldDaemon.rpcToken, [LOCAL_PROTOCOL_VERSION_HEADER]: String(LOCAL_PROTOCOL_VERSION) },
      body: JSON.stringify({ action, id: sessionId }),
    });
    await session('open');
    const page = await fetch(oldDaemon.url);
    const html = await page.text();
    const token = html.match(/window\.__COSPACE_LOCAL_TOKEN__=("[^"]+")/);
    const uiSession = html.match(/window\.__COSPACE_UI_SESSION_ID__=("[^"]+")/);
    assert.ok(token && uiSession);
    // A busy daemon is not interrupted: the host joins it and defers the swap.
    const deferred = await ensureLocalDaemon({ dataHome, runtimeHome, sourceVersionHome, version: '0.3.0-test.2' });
    assert.equal(deferred.version, '0.3.0-test.1');
    assert.equal(deferred.deferredUpgrade, true);
    assert.equal(deferred.relation, 'host-ahead');
    assert.ok(installedBuilds(runtimeHome).some(build => build.version === '0.3.0-test.2'), 'the newer build is staged before the new host leaves');
    assert.equal((await fetch(`${oldDaemon.url}__cospace/health`)).status, 200);
    await session('close');
    await fetch(`${oldDaemon.url}__cospace/ui/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cospace-token': JSON.parse(token[1]) },
      body: JSON.stringify({ id: JSON.parse(uiSession[1]), action: 'close' }),
    });
    for (let i = 0; i < 150; i++) {
      if (!existsSync(endpointFile(runtimeHome))) break;
      await wait(20);
    }
    assert.equal(existsSync(endpointFile(runtimeHome)), false, 'the idle daemon must exit once its last client left');
    const upgraded = await ensureLocalDaemon({ dataHome, runtimeHome, sourceVersionHome, version: '0.3.0-test.1' });
    assert.equal(upgraded.version, '0.3.0-test.2');
    assert.equal((await fetch(`http://${upgraded.host}:${upgraded.port}/__cospace/health`)).status, 200);
  } finally {
    await stopLocalDaemon({ dataHome, runtimeHome }).catch(() => {});
    await oldDaemon?.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('a same-version daemon with an older RPC protocol is upgraded only after active sessions close', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-protocol-switch-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = path.join(root, 'runtime');
  const runtimeId = path.basename(runtimeHome);
  const instanceId = 'legacy-protocol-instance';
  const rpcToken = 'test-rpc-token';
  const uiToken = 'test-ui-token';
  let activeMcpClients = 1;
  let activeUiSessions = 1;
  await mkdir(runtimeHome, { recursive: true, mode: 0o700 });
  await writeFile(secretFile(runtimeHome), JSON.stringify({ rpcToken, uiToken }), { mode: 0o600 });
  const server = createServer((req, res) => {
    if (req.url === '/__cospace/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ready: true, implementation: 'node', runtimeId, instanceId, version: '0.2.5', protocolVersion: LOCAL_PROTOCOL_VERSION - 1, activeMcpClients, activeUiSessions }));
      return;
    }
    if (req.url === '/__cospace/identity' && req.headers['x-cospace-rpc-token'] === rpcToken) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ runtimeId, instanceId }));
      return;
    }
    if (req.url === '/__cospace/control/stop' && req.headers['x-cospace-rpc-token'] === rpcToken) {
      void rm(endpointFile(runtimeHome), { force: true });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ result: { stopping: true } }));
      setImmediate(() => server.close());
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  await writeFile(endpointFile(runtimeHome), JSON.stringify({ pid: process.pid, runtimeId, instanceId, host: '127.0.0.1', port, version: '0.2.5', protocolVersion: LOCAL_PROTOCOL_VERSION - 1 }));
  const sourceVersionHome = path.resolve('apps/local-server/dist');
  try {
    await assert.rejects(ensureLocalDaemon({ dataHome, runtimeHome, sourceVersionHome, version: '0.2.5' }), error => error.code === 'LOCAL_SERVER_PROTOCOL_MISMATCH');
    assert.equal((await fetch(`http://127.0.0.1:${port}/__cospace/health`)).status, 200, 'the active older daemon remains available');
    activeMcpClients = 0;
    activeUiSessions = 0;
    const upgraded = await ensureLocalDaemon({ dataHome, runtimeHome, sourceVersionHome, version: '0.2.5' });
    assert.equal(upgraded.protocolVersion, LOCAL_PROTOCOL_VERSION);
    assert.equal((await fetch(`http://${upgraded.host}:${upgraded.port}/__cospace/health`)).status, 200);
  } finally {
    await stopLocalDaemon({ dataHome, runtimeHome }).catch(() => {});
    await new Promise(resolve => { if (server.listening) server.close(resolve); else resolve(); });
    await rm(root, { recursive: true, force: true });
  }
});

test('runtime installation replaces assets whose marker has an older protocol at the same package version', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-runtime-marker-'));
  const sourceVersionHome = path.join(root, 'source');
  const runtimeHome = path.join(root, 'runtime');
  await mkdir(path.join(sourceVersionHome, 'web'), { recursive: true });
  await writeFile(path.join(sourceVersionHome, 'daemon.cjs'), 'new daemon');
  await writeFile(path.join(sourceVersionHome, 'package.json'), JSON.stringify({ dataLayoutVersion: 5 }));
  await writeFile(path.join(sourceVersionHome, 'web', 'index.html'), 'new index');
  await writeFile(path.join(sourceVersionHome, 'web', 'app.js'), 'new app');
  await writeFile(path.join(sourceVersionHome, 'web', 'app.css'), 'new css');
  try {
    const { versionHome } = await installRuntimeVersion({ sourceVersionHome, runtimeHome, version: '0.2.5' });
    const markerPath = path.join(versionHome, 'runtime.json');
    const marker = JSON.parse(await readFile(markerPath, 'utf8'));
    await writeFile(markerPath, JSON.stringify({ ...marker, protocolVersion: LOCAL_PROTOCOL_VERSION - 1 }));
    await writeFile(path.join(versionHome, 'daemon.cjs'), 'old daemon');

    const { versionHome: reinstalled } = await installRuntimeVersion({ sourceVersionHome, runtimeHome, version: '0.2.5' });
    const refreshed = JSON.parse(await readFile(path.join(reinstalled, 'runtime.json'), 'utf8'));
    assert.equal(refreshed.protocolVersion, LOCAL_PROTOCOL_VERSION);
    assert.equal(await readFile(path.join(reinstalled, 'daemon.cjs'), 'utf8'), 'new daemon');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('a corrupted staged target is rejected before stopping the running daemon', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-corrupt-target-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = path.join(root, 'run');
  const sourceVersionHome = path.resolve('apps/local-server/dist');
  let daemon;
  try {
    const old = await installRuntimeVersion({ sourceVersionHome, runtimeHome, version: '0.3.0-test.1' });
    const next = await installRuntimeVersion({ sourceVersionHome, runtimeHome, version: '0.3.0-test.2' });
    daemon = await startLocalService({ dataHome, runtimeHome, versionHome: old.versionHome, version: '0.3.0-test.1', daemonIdleTimeoutMs: 0 });
    await writeFile(path.join(next.versionHome, 'web', 'app.js'), 'invalid');
    await assert.rejects(ensureLocalDaemon({ dataHome, runtimeHome, sourceVersionHome, version: '0.3.0-test.1' }), { code: 'RUNTIME_INTEGRITY_FAILED' });
    assert.equal((await (await fetch(`${daemon.url}__cospace/health`)).json()).version, '0.3.0-test.1');
  } finally { await daemon?.close().catch(() => {}); await rm(root, { recursive: true, force: true }); }
});
