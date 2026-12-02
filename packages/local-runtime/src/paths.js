import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { DATA_LAYOUT_VERSION } from '../../review-core/src/data-layout.js';

// Version 3 removes the former npm upgrade control endpoints.
export const LOCAL_PROTOCOL_VERSION = 3;
// Increment when a runtime changes the on-disk layout incompatibly.
export const LOCAL_DATA_LAYOUT_VERSION = DATA_LAYOUT_VERSION;

export function resolveDataHome(env = process.env) {
  return path.resolve(env.COSPACE_WEB_HOME || path.join(homedir(), '.cospace', 'webapp'));
}

export function resolveLegacyDataHome(env = process.env) {
  return path.resolve(env.COSPACE_WEB_HOME || path.join(homedir(), '.cospace', 'webapp'));
}

function pathApiFor(platform) {
  return platform === 'win32' ? path.win32 : path.posix;
}

function canonicalPathIncludingMissingSegments(target, pathApi) {
  const resolved = pathApi.resolve(target);
  const missingSegments = [];
  let current = resolved;
  while (true) {
    try { return pathApi.resolve(realpathSync.native(current), ...missingSegments); }
    catch (error) {
      if (error.code !== 'ENOENT' && error.code !== 'ENOTDIR') return resolved;
      const parent = pathApi.dirname(current);
      if (parent === current) return resolved;
      missingSegments.unshift(pathApi.basename(current));
      current = parent;
    }
  }
}

function appDataRoot(env, platform, pathApi) {
  if (platform === 'win32') return env.LOCALAPPDATA || pathApi.join(homedir(), 'AppData', 'Local');
  if (platform === 'darwin') return pathApi.join(env.HOME || homedir(), 'Library', 'Application Support');
  return env.XDG_DATA_HOME || pathApi.join(homedir(), '.local', 'share');
}

export function resolveRuntimeHome({ dataHome = resolveDataHome(), env = process.env, platform = process.platform } = {}) {
  const pathApi = pathApiFor(platform);
  const canonicalHome = canonicalPathIncludingMissingSegments(dataHome, pathApi);
  const profile = createHash('sha256').update(canonicalHome).digest('hex').slice(0, 16);
  return pathApi.join(appDataRoot(env, platform, pathApi), 'CoSpace', 'local-server', 'profiles', profile);
}

export const endpointFile = runtimeHome => path.join(runtimeHome, 'endpoint.json');
export const secretFile = runtimeHome => path.join(runtimeHome, 'secrets.json');
