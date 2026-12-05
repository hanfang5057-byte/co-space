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
    await rm(file);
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
      if (!['EEXIST', 'ENOTEMPTY'].includes(error.code)) throw error;
      // A peer published this exact build; its tree is complete because publish
      // is a single rename, so the marker is enough to accept it.
      if (await markerMatches(versionHome, expected)) return;
      await sleep(40 * 2 ** attempt + Math.floor(Math.random() * 40));
      if (await markerMatches(versionHome, expected)) return;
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
export async function installRuntimeVersion({ sourceVersionHome, runtimeHome, version }) {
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

async function reachableEndpoint(runtimeHome) {
  const endpoint = await readEndpoint(runtimeHome);
  if (!endpoint || endpoint.runtimeId !== path.basename(runtimeHome) || endpoint.host !== '127.0.0.1' || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) return null;
  try {
    const response = await fetch(`http://${endpoint.host}:${endpoint.port}/__cospace/health`, { signal: AbortSignal.timeout(700) });
    const health = await response.json();
    if (!response.ok || health.ready !== true || health.runtimeId !== endpoint.runtimeId) return null;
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
  await ensureSecrets(runtimeHome);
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
  let endpoint = await reachableEndpoint(runtimeHome);
  endpoint = await checkEndpoint(endpoint);
  if (endpoint) {
    return useEndpoint(endpoint);
  }

  emit('service.start');
  const lockPath = path.join(runtimeHome, 'start.lock');
  const nonce = randomBytes(16).toString('hex');
  const deadline = Date.now() + timeoutMs;
  let ownsLock = false;
  while (Date.now() < deadline) {
    endpoint = await reachableEndpoint(runtimeHome);
    endpoint = await checkEndpoint(endpoint);
    if (endpoint) {
      return useEndpoint(endpoint);
    }
    try {
      const lock = await open(lockPath, 'wx', 0o600);
      await lock.writeFile(JSON.stringify({ pid: process.pid, nonce, startedAt: Date.now() }));
      await lock.close();
      ownsLock = true;
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let lockInfo = null;
      try { lockInfo = JSON.parse(await readFile(lockPath, 'utf8')); } catch {}
      if (lockInfo?.pid && lockInfo.pid !== process.pid) {
        try { process.kill(lockInfo.pid, 0); }
        catch {
          await rm(lockPath, { force: true });
          continue;
        }
      } else {
        const info = await stat(lockPath).catch(() => null);
        if (info && Date.now() - info.mtimeMs > timeoutMs) await rm(lockPath, { force: true });
      }
      await sleep(200);
    }
  }

  if (ownsLock) {
    try {
      // A daemon may have become ready while this process acquired the lock.
      endpoint = await reachableEndpoint(runtimeHome);
      endpoint = await checkEndpoint(endpoint);
      if (endpoint) { await rm(lockPath, { force: true }); return useEndpoint(endpoint); }
      // Install while holding the start lock: one process per profile writes
      // runtime assets, so concurrent cold starts cannot race the installer.
      // Draining an existing daemon first matters when a protocol bump reuses
      // the same package version: active processes still run the old code.
      if (!versionHome) versionHome = (await installRuntimeVersion({ sourceVersionHome, runtimeHome, version })).versionHome;
      // Never create a second writer when a previous daemon is alive but its
      // health endpoint is temporarily unreachable.
      await clearDeadEndpoint(runtimeHome);
    }
    catch (error) { await rm(lockPath, { force: true }); throw error; }
    const daemonPath = path.join(versionHome, 'daemon.cjs');
    {
      const child = spawn(node, [daemonPath], {
        detached: true,
        windowsHide: true,
        stdio: 'ignore',
        env: {
          ...process.env,
          COSPACE_DATA_HOME: dataHome,
          COSPACE_RUNTIME_HOME: runtimeHome,
          COSPACE_VERSION_HOME: versionHome,
          COSPACE_PACKAGE_VERSION: version,
          ...(devPort ? { COSPACE_DEV_PORT: String(devPort) } : {}),
        },
      });
      child.unref();
    }
  }

  while (Date.now() < deadline) {
    endpoint = await reachableEndpoint(runtimeHome);
    endpoint = await checkEndpoint(endpoint);
    if (endpoint) {
      return useEndpoint(endpoint);
    }
    await sleep(200);
  }
  if (ownsLock) {
    try {
      const lockInfo = JSON.parse(await readFile(lockPath, 'utf8'));
      if (lockInfo.nonce === nonce) await rm(lockPath, { force: true });
    } catch {}
  }
  emit('service.failure', { level: 'error', errorCode: 'LOCAL_SERVER_START_TIMEOUT', outcome: 'failure' });
  throw Object.assign(new Error('CoSpace service did not become ready. Restart the local service and try again.'), { code: 'LOCAL_SERVER_START_TIMEOUT' });
}

export async function localServiceStatus({ dataHome = resolveDataHome(), runtimeHome = resolveRuntimeHome({ dataHome }) } = {}) {
  const endpoint = await reachableEndpoint(runtimeHome);
  return endpoint ? { running: true, compatible: endpoint.protocolVersion === LOCAL_PROTOCOL_VERSION, ...endpoint, url: `http://${endpoint.host}:${endpoint.port}/` } : { running: false, dataHome, runtimeHome };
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
