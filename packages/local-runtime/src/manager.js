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

export async function installRuntimeVersion({ sourceVersionHome, runtimeHome, version }) {
  if (!sourceVersionHome || !runtimeHome || !version) throw new TypeError('sourceVersionHome, runtimeHome, and version are required');
  const assetFiles = ['daemon.cjs', 'web/index.html', 'web/app.js', 'web/app.css'];
  const digests = async home => Object.fromEntries(await Promise.all(assetFiles.map(async name => {
    const content = await readFile(path.join(home, name));
    return [name, createHash('sha256').update(content).digest('hex')];
  })));
  const expectedHashes = await digests(sourceVersionHome);
  const runtimeBuildId = createHash('sha256').update(JSON.stringify(expectedHashes)).digest('hex').slice(0, 12);
  const versionHome = path.join(runtimeHome, 'versions', `${version}-p${LOCAL_PROTOCOL_VERSION}-${runtimeBuildId}`);
  const sourceMetadata = await readFile(path.join(sourceVersionHome, 'package.json'), 'utf8').then(JSON.parse).catch(() => ({}));
  const dataLayoutVersion = Number.isInteger(sourceMetadata.dataLayoutVersion) ? sourceMetadata.dataLayoutVersion : null;
  try {
    const marker = JSON.parse(await readFile(path.join(versionHome, 'runtime.json'), 'utf8'));
    if (marker.version === version && marker.protocolVersion === LOCAL_PROTOCOL_VERSION && JSON.stringify(marker.hashes) === JSON.stringify(expectedHashes)) {
      const installedHashes = await digests(versionHome);
      if (JSON.stringify(installedHashes) === JSON.stringify(expectedHashes)) return versionHome;
    }
    throw Object.assign(new Error(`Installed CoSpace runtime ${version} is incomplete or incompatible`), { code: 'RUNTIME_ASSETS_INVALID' });
  } catch (error) { if (!['ENOENT', 'ENOTDIR', 'RUNTIME_ASSETS_INVALID'].includes(error.code)) throw error; }
  await mkdir(path.join(runtimeHome, 'versions'), { recursive: true, mode: 0o700 });
  const staging = `${versionHome}.staging-${process.pid}-${randomBytes(6).toString('hex')}`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(path.join(staging, 'web'), { recursive: true, mode: 0o700 });
  await copyFile(path.join(sourceVersionHome, 'daemon.cjs'), path.join(staging, 'daemon.cjs'));
  for (const name of ['index.html', 'app.js', 'app.css']) await copyFile(path.join(sourceVersionHome, 'web', name), path.join(staging, 'web', name));
  const installedHashes = await digests(staging);
  if (JSON.stringify(installedHashes) !== JSON.stringify(expectedHashes)) {
    await rm(staging, { recursive: true, force: true });
    throw Object.assign(new Error('CoSpace runtime copy failed its integrity check'), { code: 'RUNTIME_INTEGRITY_FAILED' });
  }
  await writeFile(path.join(staging, 'runtime.json'), `${JSON.stringify({ version, protocolVersion: LOCAL_PROTOCOL_VERSION, dataLayoutVersion, hashes: installedHashes })}\n`, { mode: 0o600 });
  // Versioned runtime directories are content-addressed so changing assets or
  // the RPC protocol never mutates files under a daemon that may still have
  // them open. Remove only an invalid directory for this exact build key.
  await rm(versionHome, { recursive: true, force: true });
  try { await rename(staging, versionHome); }
  catch (error) {
    await rm(staging, { recursive: true, force: true });
    if (error.code !== 'EEXIST' && error.code !== 'ENOTEMPTY') throw error;
    try {
      const marker = JSON.parse(await readFile(path.join(versionHome, 'runtime.json'), 'utf8'));
      if (marker.version === version && marker.protocolVersion === LOCAL_PROTOCOL_VERSION && JSON.stringify(marker.hashes) === JSON.stringify(expectedHashes) && JSON.stringify(await digests(versionHome)) === JSON.stringify(expectedHashes)) return versionHome;
    } catch {}
    throw Object.assign(new Error(`Could not install CoSpace runtime ${version}`), { code: 'RUNTIME_INSTALL_CONFLICT' });
  }
  return versionHome;
}

async function reachableEndpoint(runtimeHome) {
  const endpoint = await readEndpoint(runtimeHome);
  if (!endpoint || endpoint.runtimeId !== path.basename(runtimeHome) || endpoint.host !== '127.0.0.1' || !Number.isInteger(endpoint.port) || endpoint.port < 1 || endpoint.port > 65535) return null;
  try {
    const response = await fetch(`http://${endpoint.host}:${endpoint.port}/__cospace/health`, { signal: AbortSignal.timeout(700) });
    const health = await response.json();
    if (!response.ok || health.ready !== true || health.runtimeId !== endpoint.runtimeId) return null;
    return { ...endpoint, implementation: health.implementation, version: health.version, protocolVersion: health.protocolVersion, activeMcpClients: health.activeMcpClients || 0, activeUiSessions: health.activeUiSessions || 0, logStatus: ['available', 'unavailable', 'pending'].includes(health.logStatus) ? health.logStatus : 'unknown' };
  } catch { return null; }
}

function assertCompatible(endpoint) {
  if (endpoint && (endpoint.protocolVersion !== LOCAL_PROTOCOL_VERSION || endpoint.implementation !== 'node')) {
    throw Object.assign(new Error(`CoSpace service protocol ${endpoint.protocolVersion} is incompatible. Save documents, disconnect Agents and restart the local service.`), { code: 'LOCAL_SERVER_PROTOCOL_MISMATCH' });
  }
}

export async function ensureLocalDaemon({ dataHome = resolveDataHome(), runtimeHome = resolveRuntimeHome({ dataHome }), versionHome, sourceVersionHome, version = '0.0.0', node = process.execPath, timeoutMs = 20000, devPort, diagnostics = () => {} } = {}) {
  await mkdir(runtimeHome, { recursive: true, mode: 0o700 });
  await ensureSecrets(runtimeHome);
  const emit = (...args) => { try { diagnostics(...args); } catch {} };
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
    if (current && version !== '0.0.0' && current.version !== version) {
      if (current.activeMcpClients > 0 || current.activeUiSessions > 0) {
        throw Object.assign(new Error(`CoSpace ${current.version} is still in use by ${current.activeMcpClients} Agent connection(s) and ${current.activeUiSessions} review page(s). Close them before starting ${version}.`), { code: 'LOCAL_SERVER_VERSION_MISMATCH' });
      }
      await stopLocalDaemon({ dataHome, runtimeHome });
      return null;
    }
    return current;
  };
  let endpoint = await reachableEndpoint(runtimeHome);
  endpoint = await checkEndpoint(endpoint);
  if (endpoint) {
    return useEndpoint(endpoint);
  }

  // Check for and safely drain an existing daemon before replacing assets in
  // its version directory. This matters when a protocol bump reuses the same
  // package version: active processes still execute the old in-memory code.
  if (!versionHome) versionHome = await installRuntimeVersion({ sourceVersionHome, runtimeHome, version });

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
