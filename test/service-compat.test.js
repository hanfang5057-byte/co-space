import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { compareSemver } from '../packages/local-runtime/src/semver.js';
import { identityProof } from '../packages/local-runtime/src/endpoint-identity.js';
import {
  decideServiceAction,
  ensureLocalDaemon,
  guardServiceOperation,
  installedBuilds,
  migrateLocalService,
  probeLocalService,
  releaseLocalDaemon,
  selectTargetBuild,
} from '../packages/local-runtime/src/manager.js';
import { startLocalService } from '../packages/local-runtime/src/service.js';
import { endpointFile, LOCAL_PROTOCOL_VERSION, LOCAL_PROTOCOL_VERSION_HEADER, resolveRuntimeHome, secretFile } from '../packages/local-runtime/src/paths.js';
import { createTestHostApi } from './support/node-host-api.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const exec = promisify(execFile);
const json = (res, status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };

function writeRuntime(runtimeHome, name, meta) {
  const versionHome = path.join(runtimeHome, 'versions', name);
  mkdirSync(path.join(versionHome, 'web'), { recursive: true });
  writeFileSync(path.join(versionHome, 'daemon.cjs'), '// daemon\n');
  writeFileSync(path.join(versionHome, 'web', 'index.html'), '<html></html>');
  writeFileSync(path.join(versionHome, 'runtime.json'), JSON.stringify(meta));
  return versionHome;
}

async function fakeDaemon({ runtimeHome, version, protocolVersion = LOCAL_PROTOCOL_VERSION, dataLayoutVersion = 5, activeMcpClients = 0, activeUiSessions = 0 }) {
  const runtimeId = path.basename(runtimeHome);
  mkdirSync(runtimeHome, { recursive: true });
  const secrets = { uiToken: 'ui-token', rpcToken: 'rpc-token' };
  writeFileSync(secretFile(runtimeHome), JSON.stringify(secrets));
  const state = { stopped: 0, released: 0, instanceId: `instance-${runtimeId}` };
  const server = createServer((req, res) => {
    const url = req.url;
    if (req.method === 'GET' && url === '/__cospace/health') {
      return json(res, 200, { ready: true, implementation: 'node', runtimeId, instanceId: state.instanceId, version, protocolVersion, buildId: 'abcdef123456', mode: 'prod', dataLayoutVersion, activeMcpClients, activeUiSessions, logStatus: 'unknown' });
    }
    if (req.method === 'GET' && url === '/__cospace/identity') {
      if (req.headers['x-cospace-challenge']) return json(res, 200, { runtimeId, instanceId: state.instanceId, proof: identityProof(secrets.rpcToken, req.headers['x-cospace-challenge'], runtimeId, state.instanceId) });
      const ok = req.headers['x-cospace-rpc-token'] === secrets.rpcToken;
      return json(res, ok ? 200 : 403, ok ? { runtimeId, instanceId: state.instanceId } : { error: { code: 'FORBIDDEN' } });
    }
    if (req.method === 'POST' && url === '/__cospace/control/stop') { state.stopped++; return json(res, 200, { result: { stopping: true } }); }
    if (req.method === 'POST' && url === '/__cospace/control/release') { state.released++; return json(res, 200, { result: { released: true, graceMs: 50 } }); }
    return json(res, 404, { error: { code: 'NOT_FOUND' } });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const endpoint = { pid: process.pid, runtimeId, instanceId: state.instanceId, host: '127.0.0.1', port: server.address().port, version, protocolVersion, buildId: 'abcdef123456', mode: 'prod' };
  writeFileSync(endpointFile(runtimeHome), JSON.stringify(endpoint));
  return { server, state, endpoint, close: () => new Promise(resolve => server.close(resolve)) };
}

test('SemVer precedence orders prereleases below their release and numerics numerically', () => {
  assert.equal(compareSemver('0.2.3', '0.2.3-rc.1'), 1);
  assert.equal(compareSemver('0.2.3-rc.1', '0.2.3-rc.2'), -1);
  assert.equal(compareSemver('0.2.10', '0.2.9'), 1);
  assert.equal(compareSemver('0.2.6-rc.1', '0.2.5'), 1);
  assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0-alpha'), 1);
  assert.throws(() => compareSemver('0.2', '0.2.3'));
});

test('service action policy never downgrades by default and only replaces strictly newer targets', () => {
  assert.equal(decideServiceAction({ runningVersion: '0.2.3', targetVersion: '0.2.6' }), 'upgrade');
  assert.equal(decideServiceAction({ runningVersion: '0.2.6', targetVersion: '0.2.3' }), 'refuse');
  assert.equal(decideServiceAction({ runningVersion: '0.2.6', targetVersion: '0.2.3', allowDowngrade: true }), 'downgrade');
  assert.equal(decideServiceAction({ runningVersion: '0.2.6', targetVersion: '0.2.6' }), 'join');
  assert.equal(decideServiceAction({ runningVersion: '0.2.6-rc.1', targetVersion: '0.2.6' }), 'upgrade');
});

test('installed builds are read from version directories and the newest compatible one becomes the target', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-compat-target-'));
  const runtimeHome = path.join(root, 'run');
  try {
    writeRuntime(runtimeHome, '0.2.3-p5-aaaaaaaaaaaa', { version: '0.2.3', protocolVersion: 5, dataLayoutVersion: 5, buildId: 'aaaaaaaaaaaa' });
    writeRuntime(runtimeHome, '0.2.6-p7-bbbbbbbbbbbb', { version: '0.2.6', protocolVersion: LOCAL_PROTOCOL_VERSION, dataLayoutVersion: 5, buildId: 'bbbbbbbbbbbb' });
    writeRuntime(runtimeHome, '0.3.0-p9-cccccccccccc', { version: '0.3.0', protocolVersion: LOCAL_PROTOCOL_VERSION + 1, dataLayoutVersion: 5, buildId: 'cccccccccccc' });
    const builds = installedBuilds(runtimeHome);
    assert.equal(builds.length, 3);
    const target = selectTargetBuild({ builds, ownVersion: '0.2.4', ownBuildId: 'dddddddddddd' });
    assert.equal(target.version, '0.2.6');
    assert.equal(target.own, false);
    const ownNewer = selectTargetBuild({ builds, ownVersion: '0.2.7', ownBuildId: 'eeeeeeeeeeee' });
    assert.equal(ownNewer.version, '0.2.7');
    assert.equal(ownNewer.own, true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('probe reports the daemon relation instead of a bare boolean', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-compat-probe-'));
  const runtimeHome = path.join(root, 'run');
  const fake = await fakeDaemon({ runtimeHome, version: '0.2.6' });
  try {
    const behind = await probeLocalService({ dataHome: path.join(root, 'data'), runtimeHome, version: '0.2.3' });
    assert.equal(behind.relation, 'daemon-ahead');
    assert.equal(behind.pluginBehind, true);
    assert.equal(behind.upgradeRequired, false);
    const ahead = await probeLocalService({ dataHome: path.join(root, 'data'), runtimeHome, version: '0.2.7' });
    assert.equal(ahead.relation, 'host-ahead');
    assert.equal(ahead.upgradeRequired, true);
    assert.equal(ahead.dataLayoutVersion, 5);
  } finally { await fake.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a newer daemon with an incompatible protocol is blocked regardless of SemVer', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-compat-incompatible-probe-'));
  const runtimeHome = path.join(root, 'run');
  const fake = await fakeDaemon({ runtimeHome, version: '0.3.0', protocolVersion: LOCAL_PROTOCOL_VERSION + 1, dataLayoutVersion: 5 });
  try {
    const status = await probeLocalService({ dataHome: path.join(root, 'data'), runtimeHome, version: '0.2.6' });
    assert.equal(status.relation, 'incompatible-protocol');
    assert.equal(status.compatible, false);
    assert.equal(status.protocolBlocked, true);
    assert.equal(status.pluginBehind, false, 'protocol mismatch must not be downgraded to a non-blocking version notice');
  } finally { await fake.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a compatible protocol does not bypass a newer incompatible data layout', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-compat-incompatible-layout-'));
  const runtimeHome = path.join(root, 'run');
  const fake = await fakeDaemon({ runtimeHome, version: '0.2.4', protocolVersion: LOCAL_PROTOCOL_VERSION, dataLayoutVersion: 99 });
  try {
    const status = await probeLocalService({ dataHome: path.join(root, 'data'), runtimeHome, version: '0.2.6' });
    assert.equal(status.compatible, true, 'the protocol itself is compatible');
    assert.equal(status.dataLayoutBlocked, true);
    assert.equal(status.relation, 'incompatible-data');
    assert.equal(status.pluginBehind, false);
    assert.equal(status.upgradeRequired, false);
  } finally { await fake.close(); rmSync(root, { recursive: true, force: true }); }
});

test('ensure joins a newer compatible daemon instead of replacing it', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-compat-join-'));
  const runtimeHome = path.join(root, 'run');
  const fake = await fakeDaemon({ runtimeHome, version: '0.2.6' });
  try {
    const endpoint = await ensureLocalDaemon({ dataHome: path.join(root, 'data'), runtimeHome, version: '0.2.3', timeoutMs: 1000 });
    assert.equal(endpoint.version, '0.2.6');
    assert.equal(endpoint.relation, 'daemon-ahead');
    assert.equal(fake.state.stopped, 0, 'a newer daemon must never be stopped by an older host');
  } finally { await fake.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a cached newer runtime does not hide that the running daemon is newer than the MCP package', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-compat-cached-plugin-behind-'));
  const runtimeHome = path.join(root, 'run');
  writeRuntime(runtimeHome, '0.2.6-p5-bbbbbbbbbbbb', { version: '0.2.6', protocolVersion: LOCAL_PROTOCOL_VERSION, dataLayoutVersion: 5, buildId: 'bbbbbbbbbbbb' });
  const fake = await fakeDaemon({ runtimeHome, version: '0.2.6' });
  try {
    const endpoint = await ensureLocalDaemon({ dataHome: path.join(root, 'data'), runtimeHome, version: '0.2.6-rc.2', timeoutMs: 1000 });
    assert.equal(endpoint.targetVersion, '0.2.6', 'the compatible cached runtime may serve the request');
    assert.equal(endpoint.relation, 'daemon-ahead', 'compare the daemon with the requested MCP package version');
    assert.equal(endpoint.pluginBehind, true);
  } finally { await fake.close(); rmSync(root, { recursive: true, force: true }); }
});

test('ensure blocks a newer daemon whose protocol is incompatible with a protocol-specific error', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-compat-protocol-'));
  const runtimeHome = path.join(root, 'run');
  const fake = await fakeDaemon({ runtimeHome, version: '0.3.0', protocolVersion: LOCAL_PROTOCOL_VERSION + 1, dataLayoutVersion: 5 });
  try {
    await assert.rejects(
      () => ensureLocalDaemon({ dataHome: path.join(root, 'data'), runtimeHome, version: '0.2.3', timeoutMs: 1000 }),
      error => error.code === 'LOCAL_SERVER_PROTOCOL_MISMATCH',
    );
    assert.equal(fake.state.stopped, 0);
  } finally { await fake.close(); rmSync(root, { recursive: true, force: true }); }
});

test('a busy older daemon stays available until its ordinary idle timeout', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-compat-retire-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = path.join(root, 'run');
  const daemon = await startLocalService({ dataHome, runtimeHome, versionHome: root, version: '0.2.3', daemonIdleTimeoutMs: 300 });
  const sessionId = 'compat-retire-session';
  try {
    assert.equal((await fetch(`${daemon.url}__cospace/mcp/session`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': daemon.rpcToken, [LOCAL_PROTOCOL_VERSION_HEADER]: String(LOCAL_PROTOCOL_VERSION) }, body: JSON.stringify({ action: 'open', id: sessionId }) })).status, 200);
    const endpoint = await ensureLocalDaemon({ dataHome, runtimeHome, sourceVersionHome: path.resolve('apps/local-server/dist'), version: '0.2.6', timeoutMs: 5000 });
    assert.equal(endpoint.deferredUpgrade, true);
    assert.equal((await fetch(`${daemon.url}__cospace/health`)).status, 200, 'the busy daemon keeps serving');
    assert.equal((await fetch(`${daemon.url}__cospace/mcp/session`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': daemon.rpcToken, [LOCAL_PROTOCOL_VERSION_HEADER]: String(LOCAL_PROTOCOL_VERSION) }, body: JSON.stringify({ action: 'close', id: sessionId }) })).status, 200);
    for (let i = 0; i < 100; i++) {
      if (!existsSync(endpointFile(runtimeHome))) return;
      await wait(20);
    }
    throw new Error('the idle daemon did not stop after its last client left');
  } finally { await daemon.close().catch(() => {}); rmSync(root, { recursive: true, force: true }); }
});

test('legacy retire requests do not schedule a separate shutdown', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-compat-release-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = path.join(root, 'run');
  const daemon = await startLocalService({ dataHome, runtimeHome, versionHome: root, version: '0.2.3', daemonIdleTimeoutMs: 60_000, releaseGraceMs: 100 });
  const sessionId = 'compat-release-session';
  try {
    await fetch(`${daemon.url}__cospace/mcp/session`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': daemon.rpcToken, [LOCAL_PROTOCOL_VERSION_HEADER]: String(LOCAL_PROTOCOL_VERSION) }, body: JSON.stringify({ action: 'open', id: sessionId }) });
    const released = await releaseLocalDaemon({ runtimeHome, dataHome, intent: 'retire' });
    assert.equal(released.released, false);
    assert.equal(released.pending, false);
    await wait(200);
    assert.equal((await fetch(`${daemon.url}__cospace/health`)).status, 200, 'a retire request cannot stop a busy daemon');
    await fetch(`${daemon.url}__cospace/mcp/session`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': daemon.rpcToken, [LOCAL_PROTOCOL_VERSION_HEADER]: String(LOCAL_PROTOCOL_VERSION) }, body: JSON.stringify({ action: 'close', id: sessionId }) });
    await wait(200);
    assert.equal((await fetch(`${daemon.url}__cospace/health`)).status, 200);
  } finally { await daemon.close().catch(() => {}); rmSync(root, { recursive: true, force: true }); }
});

test('a layout upgrade is refused without explicit permission and migrates with a backup when allowed', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-compat-layout-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = path.join(root, 'run');
  mkdirSync(dataHome, { recursive: true });
  const file = path.join(dataHome, 'review.sqlite');
  const legacy = new DatabaseSync(file);
  try {
    legacy.exec(readFileSync(new URL('./fixtures/rust-review-schema-v4.sql', import.meta.url), 'utf8'));
    legacy.exec(`
      INSERT INTO review_documents(id,version,content,created_at,updated_at) VALUES('legacy-doc',0,'Draft','2026-01-01','2026-01-01');
      INSERT INTO space_meta(key,value) VALUES('schema','markdown-text-v4');
      INSERT INTO cospace_data_layout(id,version) VALUES(1,4);
    `);
  } finally { legacy.close(); }
  try {
    await assert.rejects(
      () => startLocalService({ dataHome, runtimeHome, versionHome: root, allowMigration: false }),
      error => error.code === 'DATA_LAYOUT_MIGRATION_REQUIRED',
    );
    const migrated = await migrateLocalService({ dataHome, runtimeHome });
    assert.equal(migrated.dataLayoutVersion, 5);
    assert.equal(existsSync(path.join(dataHome, 'review.sqlite.pre-v5.bak')), true);
    const daemon = await startLocalService({ dataHome, runtimeHome, versionHome: root, version: '0.2.3' });
    const health = await (await fetch(`${daemon.url}__cospace/health`)).json();
    assert.equal(health.dataLayoutVersion, 5);
    await daemon.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('host API exposes an upgrade method only when the host owns a service', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-compat-api-'));
  let upgrades = 0;
  // The support helper closes the SQLite services; Windows keeps the file
  // locked otherwise and the temp-directory cleanup fails.
  const host = createTestHostApi({ home: root, service: { upgrade: async () => { upgrades++; return { migrated: true, dataLayoutVersion: 5 }; } } });
  try {
    assert.deepEqual(await host.dispatch('upgradeService'), { migrated: true, dataLayoutVersion: 5 });
    assert.equal(upgrades, 1);
  } finally { host.close(); rmSync(root, { recursive: true, force: true }); }
});


test('a fresh data home needs no migration even when automatic migration is disabled', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-compat-fresh-'));
  const daemon = await startLocalService({ dataHome: path.join(root, 'data'), runtimeHome: path.join(root, 'run'), versionHome: root, version: '0.2.3', allowMigration: false });
  try {
    const health = await (await fetch(`${daemon.url}__cospace/health`)).json();
    assert.equal(health.dataLayoutVersion, 5);
  } finally { await daemon.close(); rmSync(root, { recursive: true, force: true }); }
});

test('daemon rejects missing or incompatible MCP protocols before dispatch', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-protocol-gate-'));
  const daemon = await startLocalService({ dataHome: path.join(root, 'data'), runtimeHome: path.join(root, 'run'), versionHome: root, version: '0.2.6', daemonIdleTimeoutMs: 0 });
  const post = (url, headers, body) => fetch(`${daemon.url}${url}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': daemon.rpcToken, ...headers }, body: JSON.stringify(body) });
  try {
    const session = await post('__cospace/mcp/session', { [LOCAL_PROTOCOL_VERSION_HEADER]: String(LOCAL_PROTOCOL_VERSION - 1) }, { action: 'open', id: 'old-protocol-session-123' });
    assert.equal(session.status, 409);
    assert.equal((await session.json()).error.code, 'LOCAL_SERVER_PROTOCOL_MISMATCH');

    const request = { method: 'createDocument', args: { content: '# Protocol gate', operationId: 'protocol-gate-create' } };
    const missing = await post('__cospace/mcp/rpc', {}, request);
    assert.equal(missing.status, 409);
    assert.equal((await missing.json()).error.code, 'LOCAL_SERVER_PROTOCOL_MISMATCH');
    const old = await post('__cospace/mcp/rpc', { [LOCAL_PROTOCOL_VERSION_HEADER]: String(LOCAL_PROTOCOL_VERSION - 1) }, request);
    assert.equal(old.status, 409);

    const current = await post('__cospace/mcp/rpc', { [LOCAL_PROTOCOL_VERSION_HEADER]: String(LOCAL_PROTOCOL_VERSION) }, request);
    assert.equal(current.status, 200);
    assert.match((await current.json()).result.id, /^doc-[0-9a-f-]{36}$/);
  } finally { await daemon.close().catch(() => {}); rmSync(root, { recursive: true, force: true }); }
});

test('the CLI upgrades the data layout with a backup', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-compat-cli-'));
  const dataHome = path.join(root, 'data');
  mkdirSync(dataHome, { recursive: true });
  const file = path.join(dataHome, 'review.sqlite');
  const legacy = new DatabaseSync(file);
  try {
    legacy.exec(readFileSync(new URL('./fixtures/rust-review-schema-v4.sql', import.meta.url), 'utf8'));
    legacy.exec(`
      INSERT INTO review_documents(id,version,content,created_at,updated_at) VALUES('cli-doc',0,'Draft','2026-01-01','2026-01-01');
      INSERT INTO space_meta(key,value) VALUES('schema','markdown-text-v4');
      INSERT INTO cospace_data_layout(id,version) VALUES(1,4);
    `);
  } finally { legacy.close(); }
  try {
    const bin = path.resolve('apps/local-server/bin/cospace-local.js');
    const env = { ...process.env, COSPACE_WEB_HOME: dataHome, XDG_DATA_HOME: path.join(root, 'xdg') };
    const output = execFileSync(process.execPath, [bin, 'service', 'upgrade'], { env, encoding: 'utf8' });
    assert.match(output, /data layout: 5/);
    assert.equal(existsSync(path.join(dataHome, 'review.sqlite.pre-v5.bak')), true);
    const check = new DatabaseSync(file, { readOnly: true });
    try { assert.equal(check.prepare('SELECT version FROM cospace_data_layout WHERE id=1').get().version, 5); } finally { check.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test('a service operation is idempotent per operation id and rejects a concurrent different one', async () => {
  const runtimeHome = path.join(tmpdir(), `cospace-op-${Date.now()}-${Math.random().toString(16).slice(2)}`);
  let runs = 0;
  const first = guardServiceOperation({
    runtimeHome,
    operationId: 'op-aaaaaaaa',
    run: async () => { runs++; await wait(30); return { value: 1 }; },
  });
  const same = guardServiceOperation({
    runtimeHome,
    operationId: 'op-aaaaaaaa',
    run: async () => { runs++; return { value: 2 }; },
  });
  await assert.rejects(
    () => Promise.resolve().then(() => guardServiceOperation({ runtimeHome, operationId: 'op-bbbbbbbb', run: async () => ({ value: 3 }) })),
    error => error.code === 'SERVICE_RESTART_CONFLICT',
  );
  assert.deepEqual(await first, { value: 1 });
  assert.deepEqual(await same, { value: 1 });
  assert.equal(runs, 1);
  // A completed operation replays its result instead of running again.
  assert.deepEqual(await guardServiceOperation({ runtimeHome, operationId: 'op-aaaaaaaa', run: async () => { runs++; return { value: 4 }; } }), { value: 1 });
  assert.equal(runs, 1);
  // Without an operation id, concurrent calls still conflict.
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const bare = guardServiceOperation({ runtimeHome, run: async () => { await gate; return { value: 5 }; } });
  await assert.rejects(
    () => Promise.resolve().then(() => guardServiceOperation({ runtimeHome, run: async () => ({ value: 6 }) })),
    error => error.code === 'SERVICE_RESTART_CONFLICT',
  );
  release();
  assert.deepEqual(await bare, { value: 5 });
});

test('host API forwards the operation id to restart and upgrade', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-compat-op-api-'));
  const calls = [];
  const host = createTestHostApi({
    home: root,
    service: {
      restart: async operationId => { calls.push(['restart', operationId]); return { restarted: true }; },
      upgrade: async operationId => { calls.push(['upgrade', operationId]); return { dataLayoutVersion: 5 }; },
    },
  });
  try {
    assert.deepEqual(await host.dispatch('restartService', { operationId: 'op-cccccccc' }), { restarted: true });
    assert.deepEqual(await host.dispatch('upgradeService', { operationId: 'op-dddddddd' }), { dataLayoutVersion: 5 });
    assert.deepEqual(calls, [['restart', 'op-cccccccc'], ['upgrade', 'op-dddddddd']]);
  } finally { host.close(); rmSync(root, { recursive: true, force: true }); }
});


test('service status reports the relation and the next action', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-compat-status-'));
  const dataHome = path.join(root, 'data');
  const env = { ...process.env, HOME: root, XDG_DATA_HOME: path.join(root, 'xdg'), COSPACE_WEB_HOME: dataHome };
  const runtimeHome = resolveRuntimeHome({ dataHome, env: { HOME: root, XDG_DATA_HOME: path.join(root, 'xdg') }, platform: process.platform });
  const bin = path.resolve('apps/local-server/bin/cospace-local.js');
  let newer;
  try {
    newer = await fakeDaemon({ runtimeHome, version: '99.0.0' });
    const behind = (await exec(process.execPath, [bin, 'service', 'status'], { env })).stdout;
    assert.match(behind, /relation daemon-ahead/);
    assert.match(behind, /upgrade the package/i);
    await newer.close(); newer = null;
    const older = await fakeDaemon({ runtimeHome, version: '0.0.1' });
    try {
      const ahead = (await exec(process.execPath, [bin, 'service', 'status'], { env })).stdout;
      assert.match(ahead, /relation host-ahead/);
      assert.match(ahead, /service restart/i);
    } finally { await older.close(); }
  } finally { await newer?.close().catch(() => {}); rmSync(root, { recursive: true, force: true }); }
});
