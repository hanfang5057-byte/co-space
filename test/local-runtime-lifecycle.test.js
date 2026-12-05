import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { appendFile, cp, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request } from 'node:http';
import { identityProof } from '../packages/local-runtime/src/endpoint-identity.js';
import os from 'node:os';
import path from 'node:path';
import { startLocalService } from '../packages/local-runtime/src/service.js';
import { endpointFile, LOCAL_PROTOCOL_VERSION, LOCAL_PROTOCOL_VERSION_HEADER, resolveRuntimeHome, secretFile } from '../packages/local-runtime/src/paths.js';
import { ensureLocalDaemon, installRuntimeVersion, installedBuilds, restartLocalService, stopLocalDaemon } from '../packages/local-runtime/src/manager.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('stop waits for an in-flight write before releasing the profile', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-drain-'));
  const dataHome = path.join(root, 'data'), runtimeHome = path.join(root, 'runtime');
  const versionHome = path.resolve('apps/local-server/dist');
  let daemon, replacement, pending;
  try {
    daemon = await startLocalService({ dataHome, runtimeHome, versionHome });
    const body = JSON.stringify({ method: 'createDocument', args: { content: '# Drained', operationId: 'drain-create-1' } });
    let responseResolve, responseReject;
    const completed = new Promise((resolve, reject) => { responseResolve = resolve; responseReject = reject; });
    pending = request(`${daemon.url}__cospace/mcp/rpc`, { method: 'POST', headers: {
      'content-type': 'application/json', 'content-length': Buffer.byteLength(body),
      'x-cospace-rpc-token': daemon.rpcToken, [LOCAL_PROTOCOL_VERSION_HEADER]: String(LOCAL_PROTOCOL_VERSION),
    } }, res => { let data = ''; res.setEncoding('utf8'); res.on('data', chunk => { data += chunk; }); res.on('end', () => responseResolve({ status: res.statusCode, body: JSON.parse(data) })); });
    pending.on('error', responseReject);
    pending.write(body.slice(0, 1));
    let busy = false;
    for (let i = 0; i < 100 && !busy; i++) {
      const res = await fetch(`${daemon.url}__cospace/control/stop`, { method: 'POST', headers: { 'x-cospace-rpc-token': daemon.rpcToken } });
      if (res.status === 409) busy = (await res.json()).error.details.inFlight === 1;
      else assert.fail('daemon stopped before the write was registered');
      if (!busy) await wait(10);
    }
    assert.equal(busy, true);
    let stopped = false;
    const stopping = stopLocalDaemon({ dataHome, runtimeHome }).then(result => { stopped = true; return result; });
    await wait(150);
    assert.equal(stopped, false, 'stop must wait for the pending request');
    pending.end(body.slice(1));
    const result = await completed;
    assert.equal(result.status, 200);
    assert.equal((await stopping).stopped, true);
    replacement = await startLocalService({ dataHome, runtimeHome, versionHome });
    const read = await fetch(`${replacement.url}__cospace/mcp/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': replacement.rpcToken, [LOCAL_PROTOCOL_VERSION_HEADER]: String(LOCAL_PROTOCOL_VERSION) }, body: JSON.stringify({ method: 'readDocument', args: { id: result.body.result.id } }) });
    assert.equal((await read.json()).result.content, '# Drained');
  } finally {
    pending?.destroy();
    await replacement?.close().catch(() => {});
    await daemon?.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('Local Server daemon remains available after its last session closes', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-daemon-idle-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = path.join(root, 'runtime');
  const versionHome = path.join(root, 'version');
  await mkdir(path.join(versionHome, 'web'), { recursive: true });
  await writeFile(path.join(versionHome, 'web', 'index.html'), '<html><!--COSPACE_TOKEN--></html>');
  const daemon = await startLocalService({ dataHome, runtimeHome, versionHome, daemonIdleTimeoutMs: 1_000, sessionSweepIntervalMs: 20 });
  try {
    await wait(1_100);
    assert.equal((await fetch(`${daemon.url}__cospace/health`)).status, 200);
    assert.equal(JSON.parse(await readFile(endpointFile(runtimeHome), 'utf8')).pid, process.pid);
    const page = await fetch(daemon.url);
    assert.equal(page.status, 200);
    const html = await page.text();
    const token = html.match(/window\.__COSPACE_LOCAL_TOKEN__=("[^"]+")/);
    const uiSession = html.match(/window\.__COSPACE_UI_SESSION_ID__=("[^"]+")/);
    assert.ok(token && uiSession);
    await wait(1_100);
    assert.equal((await fetch(`${daemon.url}__cospace/health`)).status, 200, 'open review pages keep the daemon alive');
    const closePage = await fetch(`${daemon.url}__cospace/ui/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cospace-token': JSON.parse(token[1]) },
      body: JSON.stringify({ id: JSON.parse(uiSession[1]), action: 'close' }),
    });
    assert.equal(closePage.status, 200);
    await wait(1_100);
    assert.equal((await fetch(`${daemon.url}__cospace/health`)).status, 200);
    assert.equal(JSON.parse(await readFile(endpointFile(runtimeHome), 'utf8')).pid, process.pid);
  } finally {
    await daemon.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('restart refuses to interrupt an open review page and leaves the daemon running', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-daemon-restart-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = path.join(root, 'runtime');
  const versionHome = path.join(root, 'version');
  await mkdir(path.join(versionHome, 'web'), { recursive: true });
  await writeFile(path.join(versionHome, 'web', 'index.html'), '<html></html>');
  const daemon = await startLocalService({ dataHome, runtimeHome, versionHome, daemonIdleTimeoutMs: 0 });
  try {
    await fetch(daemon.url);
    const result = await restartLocalService({ dataHome, runtimeHome, version: '0.0.0', sourceVersionHome: versionHome });
    assert.equal(result.restarted, false);
    assert.equal(result.reason, 'ACTIVE_SESSIONS');
    assert.equal(result.activeUiSessions, 1);
    assert.equal((await fetch(`${daemon.url}__cospace/health`)).status, 200, 'the refusal must not stop the service');
  } finally {
    await daemon.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test('development MCP startup replaces a same-version build', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-dev-build-drift-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = path.join(root, 'runtime');
  const sourceA = path.join(root, 'source-a');
  const sourceB = path.join(root, 'source-b');
  const base = path.resolve('apps/local-server/dist');
  const options = { dataHome, runtimeHome, version: '0.2.6-dev', replaceBuildDrift: true };
  let daemon;
  try {
    await Promise.all([cp(base, sourceA, { recursive: true }), cp(base, sourceB, { recursive: true })]);
    await appendFile(path.join(sourceB, 'web', 'app.css'), '\n/* development build drift */\n');
    const first = await ensureLocalDaemon({ ...options, sourceVersionHome: sourceA });
    daemon = await ensureLocalDaemon({ ...options, sourceVersionHome: sourceB });
    assert.notEqual(daemon.pid, first.pid);
    assert.notEqual(daemon.buildId, first.buildId);
  } finally {
    await stopLocalDaemon({ dataHome, runtimeHome }).catch(() => {});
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
    await fetch(`${oldDaemon.url}__cospace/ui/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cospace-token': JSON.parse(token[1]) },
      body: JSON.stringify({ id: JSON.parse(uiSession[1]), action: 'close' }),
    });
    assert.equal(existsSync(endpointFile(runtimeHome)), true, 'the daemon stays available until replacement is requested');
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
    if (req.url === '/__cospace/identity' && req.headers['x-cospace-challenge']) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ runtimeId, instanceId, proof: identityProof(rpcToken, req.headers['x-cospace-challenge'], runtimeId, instanceId) }));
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
