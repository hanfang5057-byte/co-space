import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { startLocalService } from '../packages/local-runtime/src/service.js';
import { endpointFile, LOCAL_PROTOCOL_VERSION, resolveRuntimeHome, secretFile } from '../packages/local-runtime/src/paths.js';
import { ensureLocalDaemon, installRuntimeVersion, stopLocalDaemon } from '../packages/local-runtime/src/manager.js';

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
    headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': daemon.rpcToken },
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

test('a new package version replaces an idle daemon and refuses to interrupt active MCP sessions', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-version-switch-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = resolveRuntimeHome({ dataHome, env: { HOME: root, XDG_DATA_HOME: path.join(root, 'xdg') }, platform: process.platform });
  const sourceVersionHome = path.resolve('apps/local-server/dist');
  const { versionHome: oldVersionHome } = await installRuntimeVersion({ sourceVersionHome, runtimeHome, version: '0.3.0-test.1' });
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
    const { versionHome: newVersionHome } = await installRuntimeVersion({ sourceVersionHome, runtimeHome, version: '0.3.0-test.2' });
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

test('a same-version daemon with an older RPC protocol is upgraded only after active sessions close', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-protocol-switch-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = path.join(root, 'runtime');
  const runtimeId = path.basename(runtimeHome);
  const rpcToken = 'test-rpc-token';
  const uiToken = 'test-ui-token';
  let activeMcpClients = 1;
  let activeUiSessions = 1;
  await mkdir(runtimeHome, { recursive: true, mode: 0o700 });
  await writeFile(secretFile(runtimeHome), JSON.stringify({ rpcToken, uiToken }), { mode: 0o600 });
  const server = createServer((req, res) => {
    if (req.url === '/__cospace/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ready: true, implementation: 'node', runtimeId, version: '0.2.5', protocolVersion: LOCAL_PROTOCOL_VERSION - 1, activeMcpClients, activeUiSessions }));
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
  await writeFile(endpointFile(runtimeHome), JSON.stringify({ pid: process.pid, runtimeId, host: '127.0.0.1', port, version: '0.2.5', protocolVersion: LOCAL_PROTOCOL_VERSION - 1 }));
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
