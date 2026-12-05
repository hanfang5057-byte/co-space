import { acquireOwnership } from './ownership.js';
import { createHash, randomBytes } from 'node:crypto';
import { open, mkdir, readFile, rm, stat, writeFile, copyFile, rename, chmod } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { endpointFile, LOCAL_PROTOCOL_VERSION, resolveDataHome, resolveRuntimeHome, secretFile } from './paths.js';

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

async function readEndpoint(runtimeHome) {
  try { return JSON.parse(await readFile(endpointFile(runtimeHome), 'utf8')); }
  catch { return null; }
}

async function clearDeadEndpoint(runtimeHome) {
  const file = endpointFile(runtimeHome);
  let source;
  try { source = await readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return; throw error; }
  let endpoint;
  try { endpoint = JSON.parse(source); } catch { throw Object.assign(new Error('CoSpace 服务状态无法确认，请先检查运行中的服务。'), { code: 'SERVICE_STATE_UNCERTAIN' }); }
  if (!Number.isInteger(endpoint.pid) || endpoint.pid <= 0) throw Object.assign(new Error('CoSpace 服务状态无法确认，请先检查运行中的服务。'), { code: 'SERVICE_STATE_UNCERTAIN' });
  try { process.kill(endpoint.pid, 0); }
  catch (error) {
    if (error.code !== 'ESRCH') throw Object.assign(new Error('CoSpace 服务状态无法确认，请先检查运行中的服务。'), { code: 'SERVICE_STATE_UNCERTAIN' });
    if (await readFile(file, 'utf8') !== source) throw Object.assign(new Error('CoSpace 服务状态已变化，请重试。'), { code: 'SERVICE_STATE_UNCERTAIN' });
    // Keep the stale advertisement until a new owner atomically replaces it.
    // Unlinking by path could remove a concurrently published endpoint.
    return;
  }
  throw Object.assign(new Error('CoSpace 服务仍在运行但暂时无法连接，请稍后重试。'), { code: 'SERVICE_STATE_UNCERTAIN' });
}

async function readSecrets(runtimeHome) {
  try { return JSON.parse(await readFile(secretFile(runtimeHome), 'utf8')); }
  catch { return null; }
}

const RUNTIME_ASSETS = ['daemon.cjs', 'web/index.html', 'web/app.js', 'web/app.css'];

async function assetDigests(home) {
  const entries = await Promise.all(RUNTIME_ASSETS.map(async name => [name, createHash('sha256').update(await readFile(path.join(home, name))).digest('hex')]));
  return Object.fromEntries(entries);
}

const buildIdOf = hashes => createHash('sha256').update(JSON.stringify(hashes)).digest('hex').slice(0, 12);

/** Content identity of one runtime source tree, or null when its assets are missing. */
export async function runtimeBuildId(sourceVersionHome) {
  try { return buildIdOf(await assetDigests(sourceVersionHome)); }
  catch { return null; }
}

/** Content identity recorded by an installed runtime directory, or null when unreadable. */
export async function installedBuildId(versionHome) {
  try {
    const marker = JSON.parse(await readFile(path.join(versionHome, 'runtime.json'), 'utf8'));
    return marker?.hashes && typeof marker.hashes === 'object' ? buildIdOf(marker.hashes) : null;
  } catch { return null; }
}

async function markerMatches(versionHome, { version, hashes }) {
  try {
    const marker = JSON.parse(await readFile(path.join(versionHome, 'runtime.json'), 'utf8'));
    if (marker.version !== version || marker.protocolVersion !== LOCAL_PROTOCOL_VERSION) return false;
    return JSON.stringify(marker.hashes) === JSON.stringify(hashes);
  } catch { return false; }
}

async function installedRuntimeIsCurrent(versionHome, expected) {
  if (!await markerMatches(versionHome, expected)) return false;
  // A directory is trusted only while its bytes still match its own marker, so
  // a tampered or partially written install cannot be reused as a valid runtime.
  try { return JSON.stringify(await assetDigests(versionHome)) === JSON.stringify(expected.hashes); }
  catch { return false; }
}

/**
 * Publish one content-addressed runtime directory.
 *
 * The directory name already commits to the bytes, so every racing installer
 * produces an identical tree: publishing is one atomic rename, and a peer that
 * won the race is simply reused. We never delete a directory that verifies, and
 * an unverifiable leftover is only removed after a backoff, because a blind
 * recursive delete races a concurrent rename and fails with ENOTEMPTY.
 */
async function publishRuntime(staging, versionHome, expected) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      await rename(staging, versionHome);
    } catch (error) {
      // Windows reports an existing directory as EPERM. Only classify it as
      // a collision when the destination actually exists; otherwise preserve
      // the original permission failure instead of deleting or masking it.
      if (error.code === 'EPERM') {
        const existing = await stat(versionHome).catch(statError => { if (statError.code === 'ENOENT') return null; throw statError; });
        if (!existing?.isDirectory()) throw error;
      } else if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      // A peer published this exact build; its tree is complete because publish
      // is a single rename; verify both its marker and asset bytes.
      if (await installedRuntimeIsCurrent(versionHome, expected)) return;
      await sleep(40 * 2 ** attempt + Math.floor(Math.random() * 40));
      if (await installedRuntimeIsCurrent(versionHome, expected)) return;
      // Only an unverifiable leftover of this build key is removed; a valid
      // install is never deleted.
      await rm(versionHome, { recursive: true, force: true }).catch(() => {});
      continue;
    }
    // The rename committed our own verified tree: prove the published bytes once.
    if (!await installedRuntimeIsCurrent(versionHome, expected)) {
      throw Object.assign(new Error('CoSpace runtime copy failed its integrity check'), { code: 'RUNTIME_INTEGRITY_FAILED' });
    }
    return;
  }
  throw Object.assign(new Error('Could not install the CoSpace runtime; another process kept replacing it.'), { code: 'RUNTIME_INSTALL_CONFLICT' });
}

/**
 * Install one runtime build under a content-addressed directory.
 *
 * Returns `{ versionHome, buildId }` so callers can compare a running daemon
 * against the build they are about to start. Concurrent installs of the same
 * build are safe: they stage identical trees and publish with one rename.
 */
async function installRuntimeVersionUnlocked({ sourceVersionHome, runtimeHome, version }) {
  if (!sourceVersionHome || !runtimeHome || !version) throw new TypeError('sourceVersionHome, runtimeHome, and version are required');
  let hashes;
  try { hashes = await assetDigests(sourceVersionHome); }
  catch { throw Object.assign(new Error('CoSpace runtime assets are missing from the package'), { code: 'RUNTIME_ASSETS_INVALID' }); }
  const buildId = buildIdOf(hashes);
  const versionHome = path.join(runtimeHome, 'versions', `${version}-p${LOCAL_PROTOCOL_VERSION}-${buildId}`);
  if (await installedRuntimeIsCurrent(versionHome, { version, hashes })) return { versionHome, buildId };
  const sourceMetadata = await readFile(path.join(sourceVersionHome, 'package.json'), 'utf8').then(JSON.parse).catch(() => ({}));
  const dataLayoutVersion = Number.isInteger(sourceMetadata.dataLayoutVersion) ? sourceMetadata.dataLayoutVersion : null;
  await mkdir(path.join(runtimeHome, 'versions'), { recursive: true, mode: 0o700 });
  const staging = `${versionHome}.staging-${process.pid}-${randomBytes(6).toString('hex')}`;
  try {
    await mkdir(path.join(staging, 'web'), { recursive: true, mode: 0o700 });
    await copyFile(path.join(sourceVersionHome, 'daemon.cjs'), path.join(staging, 'daemon.cjs'));
    for (const name of ['index.html', 'app.js', 'app.css']) await copyFile(path.join(sourceVersionHome, 'web', name), path.join(staging, 'web', name));
    if (JSON.stringify(await assetDigests(staging)) !== JSON.stringify(hashes)) {
      throw Object.assign(new Error('CoSpace runtime copy failed its integrity check'), { code: 'RUNTIME_INTEGRITY_FAILED' });
    }
    await writeFile(path.join(staging, 'runtime.json'), `${JSON.stringify({ version, protocolVersion: LOCAL_PROTOCOL_VERSION, dataLayoutVersion, hashes })}\n`, { mode: 0o600 });
    await publishRuntime(staging, versionHome, { version, hashes });
    return { versionHome, buildId };
  } finally {
    await rm(staging, { recursive: true, force: true }).catch(() => {});
  }
}


// Installers invoked outside the startup manager share the same process-owned
// SQLite lock. Never unlink it: an active installer may still hold its inode.
export async function installRuntimeVersion(options) {
  if (!options?.sourceVersionHome || !options?.runtimeHome || !options?.version) throw new TypeError('sourceVersionHome, runtimeHome, and version are required');
  const deadline = Date.now() + 20_000;
  let release;
  while (Date.now() < deadline) {
    try { release = await acquireOwnership(options.runtimeHome, 'install-coordination.sqlite'); break; }
    catch (error) {
      if (error.code !== 'SERVICE_ALREADY_RUNNING') throw error;
      await sleep(50);
    }
  }
  if (!release) throw Object.assign(new Error('CoSpace runtime installation is still in progress.'), { code: 'RUNTIME_INSTALL_CONFLICT' });
  try { return await installRuntimeVersionUnlocked(options); }
  finally { release(); }
}

async function reachableEndpoint(runtimeHome) {
  const endpoint = await readEndpoint(runtimeHome);
  if (!endpoint || endpoint.runtimeId !== path.basename(runtimeHome) || endpoint.host !== '127.0.0.1' || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) return null;
  try {
    const response = await fetch(`http://${endpoint.host}:${endpoint.port}/__cospace/health`, { signal: AbortSignal.timeout(700) });
    const health = await response.json();
    if (!response.ok || health.ready !== true || health.runtimeId !== endpoint.runtimeId) return null;
    if (health.protocolVersion >= 5) {
      if (!endpoint.instanceId || health.instanceId !== endpoint.instanceId) return null;
      const secrets = await readSecrets(runtimeHome);
      if (!secrets?.rpcToken) return null;
      const identityResponse = await fetch(`http://${endpoint.host}:${endpoint.port}/__cospace/identity`, { headers: { 'x-cospace-rpc-token': secrets.rpcToken }, signal: AbortSignal.timeout(700) });
      const identity = await identityResponse.json();
      if (!identityResponse.ok || identity.runtimeId !== endpoint.runtimeId || identity.instanceId !== endpoint.instanceId) return null;
    }
    return {
      ...endpoint,
      implementation: health.implementation,
      version: health.version,
      protocolVersion: health.protocolVersion,
      buildId: /^[0-9a-f]{12}$/.test(health.buildId ?? '') ? health.buildId : null,
      mode: health.mode === 'dev' || health.mode === 'prod' ? health.mode : null,
      activeMcpClients: health.activeMcpClients || 0,
      activeUiSessions: health.activeUiSessions || 0,
      logStatus: ['available', 'unavailable', 'pending'].includes(health.logStatus) ? health.logStatus : 'unknown',
    };
  } catch { return null; }
}

function assertCompatible(endpoint) {
  if (endpoint && (endpoint.protocolVersion !== LOCAL_PROTOCOL_VERSION || endpoint.implementation !== 'node')) {
    throw Object.assign(new Error(`CoSpace service protocol ${endpoint.protocolVersion} is incompatible. Save documents, disconnect Agents and restart the local service.`), { code: 'LOCAL_SERVER_PROTOCOL_MISMATCH' });
  }
}

export async function ensureLocalDaemon({ dataHome = resolveDataHome(), runtimeHome = resolveRuntimeHome({ dataHome }), versionHome, sourceVersionHome, version = '0.0.0', node = process.execPath, timeoutMs = 20000, devPort, allowVersionSkew = false, diagnostics = () => {} } = {}) {
  await mkdir(runtimeHome, { recursive: true, mode: 0o700 });
  const emit = (...args) => { try { diagnostics(...args); } catch {} };
  const mode = version.endsWith('-dev') ? 'dev' : 'prod';
  // The build this caller is about to run. A version directory answers for
  // itself through its marker; a source tree answers by hashing its assets.
  const wantedBuildId = sourceVersionHome ? await runtimeBuildId(sourceVersionHome) : versionHome ? await installedBuildId(versionHome) : null;
  const useEndpoint = async current => {
    emit('service.reused', { outcome: 'success' });
    const secrets = await readSecrets(runtimeHome);
    if (!secrets?.rpcToken || !secrets?.uiToken) throw new Error('CoSpace service credentials are missing; stop and restart the service to recover.');
    return { ...current, dataHome, runtimeHome, rpcToken: secrets.rpcToken, uiToken: secrets.uiToken };
  };
  const checkEndpoint = async current => {
    if (current && current.implementation === 'node' && current.protocolVersion !== LOCAL_PROTOCOL_VERSION) {
      if (current.activeMcpClients > 0 || current.activeUiSessions > 0) {
        throw Object.assign(new Error(`CoSpace protocol ${current.protocolVersion} is still in use by ${current.activeMcpClients} Agent connection(s) and ${current.activeUiSessions} review page(s). Close them before upgrading the local service.`), { code: 'LOCAL_SERVER_PROTOCOL_MISMATCH' });
      }
      await stopLocalDaemon({ dataHome, runtimeHome, allowIncompatible: true });
      return null;
    }
    assertCompatible(current);
    if (!current) return current;
    const sameVersion = current.version === version;
    // A build id is only comparable when both sides publish one: a daemon from
    // an older build reports none, and a caller that was given only a version
    // directory cannot derive one.
    const sameBuild = !wantedBuildId || !current.buildId || current.buildId === wantedBuildId;
    if (sameVersion && sameBuild) return current;
    if (allowVersionSkew) {
      // Debug hosts deliberately share one development profile. Replacing each
      // other's daemon would turn two watchers into a restart fight, so join and
      // record the skew instead of refusing or restarting.
      emit('service.skew', { level: 'warn', outcome: 'success', mode, ...(current.buildId ? { buildId: current.buildId } : {}) });
      return current;
    }
    const active = current.activeMcpClients > 0 || current.activeUiSessions > 0;
    const errorCode = sameVersion ? 'LOCAL_SERVER_BUILD_MISMATCH' : 'LOCAL_SERVER_VERSION_MISMATCH';
    const running = sameVersion ? `build ${current.buildId ?? 'unknown'}` : current.version;
    if (active) {
      throw Object.assign(new Error(`CoSpace ${running} is still in use by ${current.activeMcpClients} Agent connection(s) and ${current.activeUiSessions} review page(s). Close them before starting ${version}.`), { code: errorCode });
    }
    await stopLocalDaemon({ dataHome, runtimeHome });
    return null;
  };
  emit('service.start');
  const deadline = Date.now() + timeoutMs;
  let release;
  while (Date.now() < deadline) {
    try { release = await acquireOwnership(runtimeHome, 'start-coordination.sqlite'); break; }
    catch (error) {
      if (error.code !== 'SERVICE_ALREADY_RUNNING') throw error;
      await sleep(100);
    }
  }
  if (!release) {
    emit('service.failure', { level: 'error', errorCode: 'LOCAL_SERVER_START_TIMEOUT', outcome: 'failure' });
    throw Object.assign(new Error('CoSpace service startup is still in progress. Try again.'), { code: 'LOCAL_SERVER_START_TIMEOUT' });
  }
  try {
    await ensureSecrets(runtimeHome);
    // All version decisions and launches are serialized, including replacement.
    let endpoint = await checkEndpoint(await reachableEndpoint(runtimeHome));
    if (endpoint) return await useEndpoint(endpoint);
    if (!versionHome) versionHome = (await installRuntimeVersion({ sourceVersionHome, runtimeHome, version })).versionHome;
    await clearDeadEndpoint(runtimeHome);
    const daemonPath = path.join(versionHome, 'daemon.cjs');
    let child;
    let exited = true;
    let retryAt = 0;
    while (Date.now() < deadline) {
      endpoint = await checkEndpoint(await reachableEndpoint(runtimeHome));
      if (endpoint) return await useEndpoint(endpoint);
      if (exited && Date.now() >= retryAt) {
        exited = false;
        child = spawn(node, [daemonPath], {
          detached: true, windowsHide: true, stdio: 'ignore',
          env: { ...process.env, COSPACE_DATA_HOME: dataHome, COSPACE_RUNTIME_HOME: runtimeHome,
            COSPACE_VERSION_HOME: versionHome, COSPACE_PACKAGE_VERSION: version,
            ...(devPort ? { COSPACE_DEV_PORT: String(devPort) } : {}) },
        });
        const finished = () => { exited = true; retryAt = Date.now() + 250; };
        child.once('exit', finished);
        child.once('error', finished);
        child.unref();
      }
      await sleep(100);
    }
    emit('service.failure', { level: 'error', errorCode: 'LOCAL_SERVER_START_TIMEOUT', outcome: 'failure' });
    throw Object.assign(new Error('CoSpace service did not become ready. Retry once startup has finished.'), { code: 'LOCAL_SERVER_START_TIMEOUT' });
  } finally { release(); }

}

export async function localServiceStatus({ dataHome = resolveDataHome(), runtimeHome = resolveRuntimeHome({ dataHome }) } = {}) {
  const endpoint = await reachableEndpoint(runtimeHome);
  return endpoint ? { running: true, compatible: endpoint.protocolVersion === LOCAL_PROTOCOL_VERSION, ...endpoint, url: `http://${endpoint.host}:${endpoint.port}/` } : { running: false, dataHome, runtimeHome };
}

/**
 * Ask a running daemon to stop after a short grace once it is idle.
 *
 * A host releases the shared daemon when its plugin unloads or the host
 * shuts down, so an otherwise idle service does not linger for the full idle
 * timeout. The daemon still refuses the release while any client is attached,
 * so another host's work is never interrupted; this only shortens the tail
 * after the last client of this host disconnected.
 * @returns the daemon's answer, or `{ released: false }` when nothing runs.
 */
export async function releaseLocalDaemon({ dataHome = resolveDataHome(), runtimeHome = resolveRuntimeHome({ dataHome }), timeoutMs = 1500 } = {}) {
  const endpoint = await reachableEndpoint(runtimeHome);
  if (!endpoint) return { released: false, running: false };
  const secrets = await readSecrets(runtimeHome);
  if (!secrets?.rpcToken) return { released: false, running: true, activeMcpClients: endpoint.activeMcpClients, activeUiSessions: endpoint.activeUiSessions };
  try {
    const response = await fetch(`http://${endpoint.host}:${endpoint.port}/__cospace/control/release`, {
      method: 'POST',
      headers: { 'x-cospace-rpc-token': secrets.rpcToken },
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body?.result) return { released: false, running: true };
    return { ...body.result, running: true, version: endpoint.version, buildId: endpoint.buildId };
  } catch {
    return { released: false, running: true, errorCode: 'LOCAL_SERVER_UNAVAILABLE' };
  }
}

/**
 * Read-only view of the daemon a caller would reuse, including whether its
 * version or build differs from the one this caller ships.
 *
 * Probing never stops, starts, or replaces anything: it is the preflight a
 * host runs before the first document request so a drift is visible early.
 */
export async function probeLocalService({ dataHome = resolveDataHome(), runtimeHome = resolveRuntimeHome({ dataHome }), version, sourceVersionHome, versionHome } = {}) {
  const endpoint = await reachableEndpoint(runtimeHome);
  if (!endpoint) return { running: false, upgradeRequired: false, expectedVersion: version ?? null, dataHome, runtimeHome };
  const compatible = endpoint.implementation === 'node' && endpoint.protocolVersion === LOCAL_PROTOCOL_VERSION;
  let wantedBuildId = null;
  try { wantedBuildId = sourceVersionHome ? await runtimeBuildId(sourceVersionHome) : versionHome ? await installedBuildId(versionHome) : null; }
  catch { wantedBuildId = null; }
  const sameVersion = typeof version !== 'string' || endpoint.version === version;
  // A build id is only comparable when both sides publish one; a daemon from
  // an older build reports none, and a caller given only a version directory
  // cannot derive one.
  const sameBuild = !wantedBuildId || !endpoint.buildId || endpoint.buildId === wantedBuildId;
  const upgradeReason = !compatible ? 'protocol' : !sameVersion ? 'version' : !sameBuild ? 'build' : null;
  return {
    running: true,
    compatible,
    upgradeRequired: upgradeReason !== null,
    upgradeReason,
    version: endpoint.version,
    buildId: endpoint.buildId,
    expectedVersion: version ?? null,
    protocolVersion: endpoint.protocolVersion,
    mode: endpoint.mode,
    activeMcpClients: endpoint.activeMcpClients,
    activeUiSessions: endpoint.activeUiSessions,
    dataHome,
    runtimeHome,
    url: `http://${endpoint.host}:${endpoint.port}/`,
  };
}

/**
 * Replace the running daemon with this caller's build, refusing while any
 * client is attached so an upgrade never interrupts other hosts' work.
 * @returns `{ restarted: boolean, activeMcpClients, activeUiSessions }`.
 */
export async function restartLocalService({ dataHome = resolveDataHome(), runtimeHome = resolveRuntimeHome({ dataHome }), sourceVersionHome, version } = {}) {
  const before = await probeLocalService({ dataHome, runtimeHome, version, sourceVersionHome });
  if (before.running && (before.activeMcpClients > 0 || before.activeUiSessions > 0)) {
    return { restarted: false, running: true, activeMcpClients: before.activeMcpClients, activeUiSessions: before.activeUiSessions, reason: 'ACTIVE_SESSIONS' };
  }
  if (before.running) {
    try { await stopLocalDaemon({ dataHome, runtimeHome }); }
    catch (error) {
      // An idle daemon from a protocol this caller cannot talk to is stopped
      // explicitly; any active/incompatible refusal is left to ensure below.
      if (error.code !== 'LOCAL_SERVER_PROTOCOL_MISMATCH') throw error;
      await stopLocalDaemon({ dataHome, runtimeHome, allowIncompatible: true });
    }
  }
  const target = await ensureLocalDaemon({ dataHome, runtimeHome, sourceVersionHome, version });
  return { restarted: before.running, running: true, version: target.version ?? version ?? null, buildId: target.buildId ?? null, activeMcpClients: 0, activeUiSessions: 0 };
}

export async function stopLocalDaemon({ dataHome = resolveDataHome(), runtimeHome = resolveRuntimeHome({ dataHome }), timeoutMs = 8000, allowActiveUiSessions = false, allowIncompatible = false } = {}) {
  const endpoint = await reachableEndpoint(runtimeHome);
  if (!endpoint) return { stopped: true, wasRunning: false };
  if (!(allowIncompatible && endpoint.implementation === 'node')) assertCompatible(endpoint);
  const secrets = await readSecrets(runtimeHome);
  const response = await fetch(`http://${endpoint.host}:${endpoint.port}/__cospace/control/stop`, {
    method: 'POST',
    headers: { 'x-cospace-rpc-token': secrets?.rpcToken || '', ...(allowActiveUiSessions ? { 'content-type': 'application/json' } : {}) },
    ...(allowActiveUiSessions ? { body: JSON.stringify({ allowActiveUiSessions: true }) } : {}),
    signal: AbortSignal.timeout(1500),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    throw Object.assign(new Error(body.error?.message || `CoSpace service refused to stop (${response.status})`), { code: body.error?.code || 'LOCAL_SERVER_STOP_REJECTED', details: body.error?.details });
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { await stat(endpointFile(runtimeHome)); }
    catch (error) { if (error.code === 'ENOENT') return { stopped: true, wasRunning: true }; throw error; }
    await sleep(150);
  }
  throw Object.assign(new Error('CoSpace Local Server did not stop before the timeout'), { code: 'LOCAL_SERVER_STOP_TIMEOUT' });
}

export async function ensureSecrets(runtimeHome, { randomBytesFn = randomBytes } = {}) {
  await mkdir(runtimeHome, { recursive: true, mode: 0o700 });
  const file = secretFile(runtimeHome);
  try {
    const secrets = JSON.parse(await readFile(file, 'utf8'));
    if (typeof secrets?.uiToken !== 'string' || typeof secrets?.rpcToken !== 'string') throw Object.assign(new Error('Invalid CoSpace credentials file'), { code: 'LOCAL_SERVER_CREDENTIALS_INVALID' });
    await chmod(file, 0o600).catch(() => {});
    return secrets;
  }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const secrets = { uiToken: randomBytesFn(32).toString('base64url'), rpcToken: randomBytesFn(32).toString('base64url') };
    try { await writeFile(file, `${JSON.stringify(secrets)}\n`, { mode: 0o600, flag: 'wx' }); }
    catch (writeError) { if (writeError.code !== 'EEXIST') throw writeError; }
    const saved = JSON.parse(await readFile(file, 'utf8'));
    if (typeof saved?.uiToken !== 'string' || typeof saved?.rpcToken !== 'string') throw Object.assign(new Error('Invalid CoSpace credentials file'), { code: 'LOCAL_SERVER_CREDENTIALS_INVALID' });
    return saved;
  }
}
