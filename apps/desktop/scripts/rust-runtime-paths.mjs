import { createHash } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';

export function resolveDataHome(env = process.env) {
  const home = env.HOME || env.USERPROFILE || homedir();
  return path.resolve(env.COSPACE_DESKTOP_HOME || path.join(home, '.cospace', 'desktop'));
}

function canonicalPath(target) {
  const absolute = path.resolve(target);
  const missing = [];
  let current = absolute;
  while (true) {
    try { return path.resolve(realpathSync.native(current), ...missing); }
    catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return absolute;
      const parent = path.dirname(current);
      if (parent === current) return absolute;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

export function resolveRuntimeHome({ dataHome = resolveDataHome(), env = process.env, platform = process.platform } = {}) {
  const profile = createHash('sha256').update(canonicalPath(dataHome)).digest('hex').slice(0, 16);
  const home = env.HOME || env.USERPROFILE || homedir();
  const base = platform === 'darwin'
    ? path.join(home, 'Library', 'Application Support')
    : platform === 'win32'
      ? env.LOCALAPPDATA || path.join(home, 'AppData', 'Local')
      : env.XDG_DATA_HOME || path.join(home, '.local', 'share');
  return path.join(base, 'CoSpace', 'local-server', 'profiles', profile);
}

export const endpointFile = runtimeHome => path.join(runtimeHome, 'endpoint.json');

export async function rustServiceStatus({ dataHome = resolveDataHome(), env = process.env } = {}) {
  const runtimeHome = resolveRuntimeHome({ dataHome, env });
  let endpoint;
  try { endpoint = JSON.parse(await readFile(endpointFile(runtimeHome), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return { running: false, runtimeHome }; throw error; }
  if (endpoint.host !== '127.0.0.1' || !Number.isInteger(endpoint.port) || !Number.isInteger(endpoint.pid)) throw new Error('CoSpace endpoint is invalid.');
  const response = await fetch(`http://${endpoint.host}:${endpoint.port}/__cospace/health`, { signal: AbortSignal.timeout(2000) });
  const health = await response.json();
  if (!response.ok || health.runtimeId !== endpoint.runtimeId) throw new Error('CoSpace runtime state is uncertain.');
  return { running: true, runtimeHome, endpoint, health };
}

export async function stopIdleRustService({ dataHome = resolveDataHome(), env = process.env, timeoutMs = 8000 } = {}) {
  const current = await rustServiceStatus({ dataHome, env });
  if (!current.running) return false;
  const { runtimeHome, endpoint, health } = current;
  const secrets = JSON.parse(await readFile(path.join(runtimeHome, 'secrets.json'), 'utf8'));
  if (health.implementation !== 'rust' || health.runtimeId !== endpoint.runtimeId) throw new Error('CoSpace runtime state is not a verified Rust service.');
  if (health.activeMcpClients > 0 || health.activeUiSessions > 0) throw new Error(`CoSpace service is active (${health.activeMcpClients} Agent connection(s), ${health.activeUiSessions} review page(s)).`);
  const url = `http://${endpoint.host}:${endpoint.port}`;
  const stopped = await fetch(`${url}/__cospace/control/stop`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': secrets.rpcToken },
    body: '{}',
    signal: AbortSignal.timeout(5000),
  });
  if (!stopped.ok) throw new Error(`CoSpace service refused safe stop (${stopped.status}).`);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { process.kill(endpoint.pid, 0); }
    catch (error) { if (error.code === 'ESRCH') return true; throw error; }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('CoSpace Rust service did not exit after accepting safe stop.');
}

export async function reconcileRustServiceVersion({ expectedVersion, dataHome = resolveDataHome(), env = process.env, force = false } = {}) {
  const current = await rustServiceStatus({ dataHome, env });
  if (!current.running || current.health.implementation !== 'rust') return current;
  if (!force && current.health.version === expectedVersion) return current;
  if (current.health.activeMcpClients > 0 || current.health.activeUiSessions > 0) {
    throw new Error(`CoSpace service ${current.health.version} is active (${current.health.activeMcpClients} Agent connection(s), ${current.health.activeUiSessions} review page(s)).`);
  }
  await stopIdleRustService({ dataHome, env });
  return { ...current, running: false };
}

export function runtimeEndpointExists(dataHome, env = process.env) {
  return existsSync(endpointFile(resolveRuntimeHome({ dataHome, env })));
}
