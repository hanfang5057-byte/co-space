import { acquireOwnership, acquireServiceOwnership } from './ownership.js';
import { verifyEndpointIdentity } from './endpoint-identity.js';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { open, mkdir, readFile, rm, stat, writeFile, copyFile, rename, chmod } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { SpaceService } from '../../review-core/src/space-service.js';
import { DATA_LAYOUT_VERSION, readDataLayout } from '../../review-core/src/data-layout.js';
import { compareSemver } from './semver.js';
import { endpointFile, LOCAL_PROTOCOL_VERSION, resolveDataHome, resolveRuntimeHome, secretFile } from './paths.js';
import { rememberPreferredPort } from './port-preference.js';

const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));

// Mutating service operations are serialized per runtime home. A caller
// operation id also makes a retry replay the first result instead of restarting
// the shared service twice.
const serviceOperationRuns = new Map();
const serviceOperationResults = new Map();
const SERVICE_OPERATION_TTL_MS = 5 * 60_000;

export function guardServiceOperation({ runtimeHome, operationId, run } = {}) {
  if (typeof run !== 'function') throw new TypeError('run must be a function');
  const id = typeof operationId === 'string' && /^[A-Za-z0-9._:-]{8,200}$/.test(operationId) ? operationId : null;
  const resultKey = id ? `${runtimeHome}:${id}` : null;
  if (resultKey) {
    const done = serviceOperationResults.get(resultKey);
    if (done && Date.now() - done.at < SERVICE_OPERATION_TTL_MS) return Promise.resolve(done.result);
    if (done) serviceOperationResults.delete(resultKey);
  }
  const current = serviceOperationRuns.get(runtimeHome);
  if (current) {
    // A retry of the same operation joins its first run; anything else is
    // refused so two clicks cannot restart the service twice.
    if (id && current.operationId === id) return current.promise;
    return Promise.reject(Object.assign(new Error('Another CoSpace service operation is already running.'), { code: 'SERVICE_RESTART_CONFLICT' }));
  }
  const entry = { operationId: id, promise: null };
  serviceOperationRuns.set(runtimeHome, entry);
  entry.promise = (async () => {
    try {
      const result = await run();
      if (resultKey) serviceOperationResults.set(resultKey, { at: Date.now(), result });
      return result;
    } finally {
      if (serviceOperationRuns.get(runtimeHome) === entry) serviceOperationRuns.delete(runtimeHome);
    }
  })();
  return entry.promise;
}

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

async function verifyInstalledTarget(build, dataHome) {
  const marker = await readFile(path.join(build.versionHome, 'runtime.json'), 'utf8').then(JSON.parse).catch(() => null);
  const recordedBuildId = /-([0-9a-f]{12})$/.exec(path.basename(build.versionHome))?.[1];
  if (!marker || marker.version !== build.version || marker.protocolVersion !== LOCAL_PROTOCOL_VERSION || !marker.hashes ||
      !recordedBuildId || buildIdOf(marker.hashes) !== recordedBuildId ||
      !await installedRuntimeIsCurrent(build.versionHome, { version: build.version, hashes: marker.hashes })) {
    throw Object.assign(new Error('The installed CoSpace runtime failed its integrity check.'), { code: 'RUNTIME_INTEGRITY_FAILED' });
  }
  const existingLayout = readDataLayout(dataHome);
  if (!Number.isInteger(marker.dataLayoutVersion) || marker.dataLayoutVersion < existingLayout || marker.dataLayoutVersion > DATA_LAYOUT_VERSION) {
    throw Object.assign(new Error('The installed CoSpace runtime is incompatible with this data layout.'), { code: 'DATA_LAYOUT_MISMATCH' });
  }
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
    if (!response.ok || health.ready !== true || health.runtimeId !== endpoint.runtimeId || health.protocolVersion !== endpoint.protocolVersion) return null;
    if (health.protocolVersion >= 5) {
      if (!endpoint.instanceId || health.instanceId !== endpoint.instanceId) return null;
      const secrets = await readSecrets(runtimeHome);
      if (!secrets?.rpcToken) return null;
      if (health.protocolVersion >= 8) await verifyEndpointIdentity({ ...endpoint, rpcToken: secrets.rpcToken }, 700);
      else {
        const identityResponse = await fetch(`http://${endpoint.host}:${endpoint.port}/__cospace/identity`, { headers: { 'x-cospace-rpc-token': secrets.rpcToken }, signal: AbortSignal.timeout(700) });
        const identity = await identityResponse.json();
        if (!identityResponse.ok || identity.runtimeId !== endpoint.runtimeId || identity.instanceId !== endpoint.instanceId) return null;
      }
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
      dataLayoutVersion: Number.isInteger(health.dataLayoutVersion) ? health.dataLayoutVersion : null,
      releasePending: health.releasePending === true,
    };
  } catch { return null; }
}

function assertCompatible(endpoint) {
  if (endpoint && (endpoint.protocolVersion !== LOCAL_PROTOCOL_VERSION || endpoint.implementation !== 'node')) {
    throw Object.assign(new Error(`CoSpace service protocol ${endpoint.protocolVersion} is incompatible. Save documents, disconnect Agents and restart the local service.`), { code: 'LOCAL_SERVER_PROTOCOL_MISMATCH' });
  }
}

/** Read the runtime builds installed under one runtime home. */
export function installedBuilds(runtimeHome) {
  const directory = path.join(runtimeHome, 'versions');
  let names;
  try { names = readdirSync(directory); } catch { return []; }
  const builds = [];
  for (const name of names) {
    if (name.includes('.staging-')) continue;
    const versionHome = path.join(directory, name);
    try {
      const metadata = JSON.parse(readFileSync(path.join(versionHome, 'runtime.json'), 'utf8'));
      if (!metadata || typeof metadata.version !== 'string' || !Number.isInteger(metadata.protocolVersion)) continue;
      const suffix = /-([0-9a-f]{12})$/.exec(name)?.[1] ?? null;
      builds.push({
        versionHome,
        version: metadata.version,
        protocolVersion: metadata.protocolVersion,
        dataLayoutVersion: Number.isInteger(metadata.dataLayoutVersion) ? metadata.dataLayoutVersion : null,
        buildId: typeof metadata.buildId === 'string' && /^[0-9a-f]{12}$/.test(metadata.buildId) ? metadata.buildId : suffix,
      });
    } catch { /* an unreadable install is not a candidate */ }
  }
  return builds;
}

/**
 * Pick the newest compatible installed build, falling back to the caller's own
 * build. Compatibility here is only the RPC protocol: version and build id
 * decide which build runs, never whether another host may use it.
 */
export function selectTargetBuild({ builds = [], ownVersion, ownBuildId = null } = {}) {
  if (typeof ownVersion !== 'string') throw new TypeError('ownVersion is required');
  let best = { version: ownVersion, buildId: ownBuildId, versionHome: null, own: true };
  for (const build of builds) {
    if (build.protocolVersion !== LOCAL_PROTOCOL_VERSION) continue;
    if (typeof build.version !== 'string') continue;
    const order = compareSemver(build.version, best.version);
    if (order > 0) { best = { ...build, own: false }; continue; }
    // The same version with the identical build needs no reinstall; another
    // build of the same version keeps the caller's build as the target because
    // version order alone cannot rank them.
    if (order === 0 && best.own && ownBuildId && build.buildId === ownBuildId) best = { ...build, own: false };
  }
  return { version: best.version, buildId: best.buildId ?? null, versionHome: best.versionHome ?? null, own: Boolean(best.own) };
}

/**
 * Decide how one host treats a running daemon: join it, replace it, or leave it
 * alone. A running daemon is never replaced by an equal or lower version unless
 * the caller explicitly allows a downgrade.
 */
export function decideServiceAction({ runningVersion, targetVersion, allowDowngrade = false }) {
  const order = compareSemver(runningVersion, targetVersion);
  if (order === 0) return 'join';
  if (order < 0) return 'upgrade';
  return allowDowngrade ? 'downgrade' : 'refuse';
}

export async function ensureLocalDaemon({ dataHome = resolveDataHome(), runtimeHome = resolveRuntimeHome({ dataHome }), versionHome, sourceVersionHome, version = '0.0.0', node = process.execPath, timeoutMs = 20000, devPort, allowVersionSkew = false, allowDowngrade = process.env.COSPACE_DAEMON_ALLOW_DOWNGRADE === '1', allowMigration = process.env.COSPACE_ALLOW_AUTO_MIGRATE === '1' ? true : undefined, diagnostics = () => {} } = {}) {
  await mkdir(runtimeHome, { recursive: true, mode: 0o700 });
  const emit = (...args) => { try { diagnostics(...args); } catch {} };
  const mode = version.endsWith('-dev') ? 'dev' : 'prod';
  let builds;
  const wantedBuildId = sourceVersionHome ? await runtimeBuildId(sourceVersionHome) : versionHome ? await installedBuildId(versionHome) : null;
  // A pinned version home answers for itself; otherwise the newest compatible
  // installed build wins, and the caller's own build is the fallback target.
  let target;
  // The installed target may come from a newer compatible runtime already in
  // this profile. User-facing skew is always measured against the package the
  // host actually launched, not that cache selection.
  const relationFor = current => compareSemver(current.version, version) === 0
    ? (current.buildId && wantedBuildId && current.buildId !== wantedBuildId ? 'build-drift' : 'match')
    : compareSemver(current.version, version) > 0 ? 'daemon-ahead' : 'host-ahead';
  const useEndpoint = async (current, extra = {}) => {
    // Adopt the live daemon's port so an older build can hand over to this
    // runtime without needlessly changing the review URL on its next restart.
    await rememberPreferredPort(runtimeHome, current.port).catch(() => {});
    emit('service.reused', { outcome: 'success' });
    const secrets = await readSecrets(runtimeHome);
    if (!secrets?.rpcToken || !secrets?.uiToken) throw new Error('CoSpace service credentials are missing; stop and restart the service to recover.');
    const relation = relationFor(current);
    return { ...current, dataHome, runtimeHome, rpcToken: secrets.rpcToken, uiToken: secrets.uiToken, targetVersion: target.version, relation, pluginBehind: relation === 'daemon-ahead', upgradeRequired: relation === 'host-ahead', protocolCompatible: current.protocolVersion === LOCAL_PROTOCOL_VERSION, ...extra };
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
    builds = installedBuilds(runtimeHome);
    target = versionHome
      ? { version, buildId: wantedBuildId, versionHome, own: false }
      : selectTargetBuild({ builds, ownVersion: version, ownBuildId: wantedBuildId });
    const prepareTarget = async () => {
      if (!target.versionHome) target.versionHome = (await installRuntimeVersion({ sourceVersionHome, runtimeHome, version: target.version })).versionHome;
      await verifyInstalledTarget(target, dataHome);
      return target.versionHome;
    };
    // All version decisions and launches are serialized, including replacement.
    let endpoint = await reachableEndpoint(runtimeHome);
    if (endpoint && (endpoint.implementation !== 'node' || endpoint.protocolVersion !== LOCAL_PROTOCOL_VERSION)) {
      const busy = endpoint.activeMcpClients > 0 || endpoint.activeUiSessions > 0;
      if (compareSemver(endpoint.version, target.version) > 0 || busy) {
        if (busy && target.own && sourceVersionHome && compareSemver(target.version, endpoint.version) > 0) await prepareTarget();
        emit('service.skew', { level: 'warn', outcome: 'rejected', mode, errorCode: 'LOCAL_SERVER_PROTOCOL_MISMATCH', protocolVersion: endpoint.protocolVersion });
        const guidance = compareSemver(endpoint.version, target.version) > 0
          ? 'Update the CoSpace package to a build that supports the running service protocol, then reconnect the Agent.'
          : 'Close other CoSpace sessions, restart the Local Server with a compatible package, then reconnect the Agent.';
        throw Object.assign(new Error(`CoSpace protocol ${endpoint.protocolVersion} is incompatible with this client. ${guidance}`), { code: 'LOCAL_SERVER_PROTOCOL_MISMATCH' });
      }
      await stopLocalDaemon({ dataHome, runtimeHome, allowIncompatible: true });
      endpoint = null;
    }
    if (endpoint && Number.isInteger(endpoint.dataLayoutVersion) && endpoint.dataLayoutVersion > DATA_LAYOUT_VERSION) {
      emit('service.skew', { level: 'warn', outcome: 'rejected', mode, errorCode: 'DATA_LAYOUT_MISMATCH', dataLayoutVersion: endpoint.dataLayoutVersion });
      throw Object.assign(new Error(`CoSpace data layout ${endpoint.dataLayoutVersion} is newer than this package supports. Update the Local Server package before using this data.`), { code: 'DATA_LAYOUT_MISMATCH' });
    }
    if (endpoint) {
      const action = decideServiceAction({ runningVersion: endpoint.version, targetVersion: target.version, allowDowngrade });
      if (action === 'join') return await useEndpoint(endpoint);
      if (allowVersionSkew) {
        // Two development watchers share the development profile; replacing
        // each other's daemon would turn them into a restart fight, so the
        // debug build joins and records the skew instead.
        emit('service.skew', { level: 'warn', outcome: 'success', mode, ...(endpoint.buildId ? { buildId: endpoint.buildId } : {}) });
        return await useEndpoint(endpoint, { relation: 'build-drift', deferredUpgrade: true });
      }
      if (action === 'refuse') {
        // The daemon is ahead of this plugin. Never replace it: join it and let
        // the host tell the person to upgrade the plugin.
        emit('service.skew', { level: 'warn', outcome: 'success', mode, ...(endpoint.buildId ? { buildId: endpoint.buildId } : {}) });
        return await useEndpoint(endpoint, { relation: 'daemon-ahead', pluginBehind: true });
      }
      await prepareTarget();
      const busy = endpoint.activeMcpClients > 0 || endpoint.activeUiSessions > 0;
      if (busy) {
        if (action === 'downgrade') throw Object.assign(new Error('A busy CoSpace service cannot be downgraded; close review pages and Agent connections first.'), { code: 'ACTIVE_MCP_CLIENTS' });
        // Stage the caller's build before returning: this host may disappear
        // before another host starts the service again.
        emit('service.upgrade.deferred', { level: 'warn', outcome: 'success', count: endpoint.activeMcpClients + endpoint.activeUiSessions });
        return await useEndpoint(endpoint, { relation: 'host-ahead', deferredUpgrade: true, releasePending: false });
      }
      if (action === 'downgrade') emit('service.downgrade', { level: 'warn', outcome: 'success', ...(endpoint.buildId ? { buildId: endpoint.buildId } : {}) });
      await stopLocalDaemon({ dataHome, runtimeHome });
      endpoint = null;
    }
    const targetVersionHome = await prepareTarget();
    const databasePresent = existsSync(path.join(dataHome, 'review.sqlite'));
    const existingLayout = readDataLayout(dataHome);
    if (existingLayout > DATA_LAYOUT_VERSION) {
      throw Object.assign(new Error('CoSpace data was created by a newer runtime; upgrade this plugin before using it.'), { code: 'DATA_LAYOUT_MISMATCH' });
    }
    let migrationAllowed = allowMigration;
    if (migrationAllowed === undefined) {
      // A layout upgrade strands every older installed build, so it is automatic
      // only when no other build could still be in use.
      const otherBuilds = builds.filter(build => build.versionHome !== targetVersionHome && build.dataLayoutVersion !== null && build.dataLayoutVersion < DATA_LAYOUT_VERSION);
      migrationAllowed = otherBuilds.length === 0;
    }
    if (databasePresent && existingLayout < DATA_LAYOUT_VERSION && !migrationAllowed) {
      emit('service.layout.migration_required', { level: 'warn', outcome: 'rejected', errorCode: 'DATA_LAYOUT_MIGRATION_REQUIRED', dataLayoutVersion: existingLayout });
      throw Object.assign(new Error('CoSpace data needs a layout upgrade. Close review pages and Agent connections, then run `cospace-local service upgrade`.'), { code: 'DATA_LAYOUT_MIGRATION_REQUIRED', details: { dataLayoutVersion: existingLayout } });
    }
    await clearDeadEndpoint(runtimeHome);
    const daemonPath = path.join(targetVersionHome, 'daemon.cjs');
    let child;
    let exited = true;
    let retryAt = 0;
    while (Date.now() < deadline) {
      endpoint = await reachableEndpoint(runtimeHome);
      if (endpoint) {
        if (Number.isInteger(endpoint.dataLayoutVersion) && endpoint.dataLayoutVersion > DATA_LAYOUT_VERSION) {
          throw Object.assign(new Error(`CoSpace data layout ${endpoint.dataLayoutVersion} is newer than this package supports. Update the Local Server package before using this data.`), { code: 'DATA_LAYOUT_MISMATCH' });
        }
        if (endpoint.implementation === 'node' && endpoint.protocolVersion === LOCAL_PROTOCOL_VERSION) return await useEndpoint(endpoint);
        if (endpoint.protocolVersion !== LOCAL_PROTOCOL_VERSION || endpoint.implementation !== 'node') {
          throw Object.assign(new Error(`CoSpace service protocol ${endpoint.protocolVersion} is incompatible with this client. Update or restart the Local Server, then reconnect the Agent.`), { code: 'LOCAL_SERVER_PROTOCOL_MISMATCH' });
        }
        if (compareSemver(endpoint.version, version) > 0) {
          return await useEndpoint(endpoint, { relation: 'daemon-ahead', pluginBehind: true });
        }
      }
      if (exited && Date.now() >= retryAt) {
        exited = false;
        child = spawn(node, [daemonPath], {
          detached: true, windowsHide: true, stdio: 'ignore',
          env: { ...process.env, COSPACE_DATA_HOME: dataHome, COSPACE_RUNTIME_HOME: runtimeHome,
            COSPACE_VERSION_HOME: targetVersionHome, COSPACE_PACKAGE_VERSION: target.version,
            COSPACE_DAEMON_ALLOW_MIGRATION: migrationAllowed ? '1' : '0',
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
export async function releaseLocalDaemon({ dataHome = resolveDataHome(), runtimeHome = resolveRuntimeHome({ dataHome }), intent = 'unload', timeoutMs = 1500 } = {}) {
  const endpoint = await reachableEndpoint(runtimeHome);
  if (!endpoint) return { released: false, running: false };
  const secrets = await readSecrets(runtimeHome);
  if (!secrets?.rpcToken) return { released: false, running: true, activeMcpClients: endpoint.activeMcpClients, activeUiSessions: endpoint.activeUiSessions };
  try {
    const response = await fetch(`http://${endpoint.host}:${endpoint.port}/__cospace/control/release`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': secrets.rpcToken },
      body: JSON.stringify({ intent: intent === 'retire' ? 'retire' : 'unload' }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok || !body?.result) return { released: false, running: true };
    return { ...body.result, running: true, version: endpoint.version, buildId: endpoint.buildId };
  } catch {
    return { released: false, running: true, errorCode: 'LOCAL_SERVER_UNAVAILABLE' };
  }
}

export async function probeLocalService({ dataHome = resolveDataHome(), runtimeHome = resolveRuntimeHome({ dataHome }), version, sourceVersionHome, versionHome } = {}) {
  const builds = installedBuilds(runtimeHome);
  const wantedBuildId = sourceVersionHome ? await runtimeBuildId(sourceVersionHome) : null;
  const target = selectTargetBuild({ builds, ownVersion: version ?? '0.0.0', ownBuildId: wantedBuildId });
  let dataLayout = null;
  try { dataLayout = readDataLayout(dataHome); } catch { dataLayout = null; }
  const databasePresent = existsSync(path.join(dataHome, 'review.sqlite'));
  const migrationRequired = databasePresent && Number.isInteger(dataLayout) && dataLayout < DATA_LAYOUT_VERSION;
  const endpoint = await reachableEndpoint(runtimeHome);
  if (!endpoint) {
    const dataLayoutBlocked = Number.isInteger(dataLayout) && dataLayout > DATA_LAYOUT_VERSION;
    return { running: false, relation: 'absent', compatible: false, protocolBlocked: false, dataLayoutBlocked, supportedProtocolVersion: LOCAL_PROTOCOL_VERSION, supportedDataLayoutVersion: DATA_LAYOUT_VERSION, upgradeRequired: false, pluginBehind: false, migrationRequired, dataLayoutVersion: dataLayout, targetVersion: target.version, expectedVersion: version ?? null, dataHome, runtimeHome };
  }
  const protocolCompatible = endpoint.implementation === 'node' && endpoint.protocolVersion === LOCAL_PROTOCOL_VERSION;
  const order = typeof version === 'string' ? compareSemver(endpoint.version, version) : 0;
  const dataLayoutBlocked = (Number.isInteger(endpoint.dataLayoutVersion) && endpoint.dataLayoutVersion > DATA_LAYOUT_VERSION)
    || (Number.isInteger(dataLayout) && dataLayout > DATA_LAYOUT_VERSION);
  const relation = !protocolCompatible ? 'incompatible-protocol'
    : dataLayoutBlocked ? 'incompatible-data'
      : order > 0 ? 'daemon-ahead'
        : order < 0 ? 'host-ahead'
          : (endpoint.buildId && wantedBuildId && endpoint.buildId !== wantedBuildId ? 'build-drift' : 'match');
  const pluginBehind = protocolCompatible && !dataLayoutBlocked && relation === 'daemon-ahead';
  const upgradeRequired = protocolCompatible && !dataLayoutBlocked && relation === 'host-ahead';
  return {
    running: true,
    compatible: protocolCompatible,
    protocolBlocked: !protocolCompatible,
    dataLayoutBlocked,
    supportedProtocolVersion: LOCAL_PROTOCOL_VERSION,
    supportedDataLayoutVersion: DATA_LAYOUT_VERSION,
    relation,
    pluginBehind,
    upgradeRequired,
    migrationRequired,
    dataLayoutVersion: Number.isInteger(endpoint.dataLayoutVersion) ? endpoint.dataLayoutVersion : dataLayout,
    expectedVersion: version ?? null,
    targetVersion: target.version,
    version: endpoint.version,
    buildId: endpoint.buildId,
    runtimeId: endpoint.runtimeId,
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
 * Upgrade one data home's layout with the backup the existing migrations take.
 * The service must not be running; the data-home ownership lock enforces that.
 */
export async function migrateLocalService({ dataHome = resolveDataHome(), runtimeHome = resolveRuntimeHome({ dataHome }) } = {}) {
  const before = readDataLayout(dataHome);
  if (before > DATA_LAYOUT_VERSION) throw Object.assign(new Error('CoSpace data was created by a newer runtime; upgrade this plugin before using it.'), { code: 'DATA_LAYOUT_MISMATCH' });
  if (before === DATA_LAYOUT_VERSION) return { dataLayoutVersion: before, backupPath: null };
  const release = await acquireServiceOwnership(dataHome);
  try {
    const space = new SpaceService(dataHome);
    space.close();
  } finally { release(); }
  const after = readDataLayout(dataHome);
  const backupPath = path.join(dataHome, `review.sqlite.pre-v${DATA_LAYOUT_VERSION}.bak`);
  return { dataLayoutVersion: after, backupPath: existsSync(backupPath) ? backupPath : null };
}

/** Stop the daemon, migrate the data layout, then start the target build again. */
export async function upgradeLocalService({ dataHome = resolveDataHome(), runtimeHome = resolveRuntimeHome({ dataHome }), version = '0.0.0', sourceVersionHome, operationId } = {}) {
  return guardServiceOperation({ runtimeHome, operationId, run: async () => {
  const current = await reachableEndpoint(runtimeHome);
  if (current) await stopLocalDaemon({ dataHome, runtimeHome, allowIncompatible: true });
  const migration = await migrateLocalService({ dataHome, runtimeHome });
  const endpoint = await ensureLocalDaemon({ dataHome, runtimeHome, version, sourceVersionHome, allowMigration: true });
  const { rpcToken, uiToken, ...safe } = endpoint;
  return { ...migration, ...safe };
  }});
}

export async function restartLocalService({ dataHome = resolveDataHome(), runtimeHome = resolveRuntimeHome({ dataHome }), sourceVersionHome, version, operationId } = {}) {
  return guardServiceOperation({ runtimeHome, operationId, run: async () => {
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
  }});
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
