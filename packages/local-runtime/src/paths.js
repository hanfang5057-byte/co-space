import { createHash } from 'node:crypto';
import { homedir, tmpdir } from 'node:os';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { DATA_LAYOUT_VERSION } from '../../review-core/src/data-layout.js';

// Version 3 removes the former npm upgrade control endpoints.
// Version 4 adds the shared tree/document RPC operations used by the DSH
// adapter. Version-only checks are insufficient because both builds can have
// the same package version while a daemon from an earlier build is running.
// Version 5 requires daemon-owned lifecycle exclusion.
// Version 6 makes the daemon own folder IDs and idempotent create results.
export const LOCAL_PROTOCOL_VERSION = 6;
// Increment when a runtime changes the on-disk layout incompatibly.
export const LOCAL_DATA_LAYOUT_VERSION = DATA_LAYOUT_VERSION;

const invalidEnvPath = name => Object.assign(
  new Error(`${name} must be an absolute path; shell expansion and relative paths are not accepted`),
  { code: 'INVALID_INPUT' },
);

/**
 * Resolve one path-valued environment variable.
 *
 * An unset variable means "use the product default", which is the ordinary
 * npx/DSH launch. A variable that is set must be an absolute path: silently
 * resolving `./data` against the current directory, or turning `~/x` into a
 * literal `~` directory, makes two hosts disagree about the profile without any
 * error. Failing closed here happens before anything is created on disk.
 */
export function envAbsolutePath(name, value, pathApi = path) {
  if (value === undefined) return null;
  if (typeof value !== 'string' || value === '' || value !== value.trim() || value.startsWith('~') || !pathApi.isAbsolute(value)) throw invalidEnvPath(name);
  return value;
}

export function resolveDataHome(env = process.env) {
  return path.resolve(envAbsolutePath('COSPACE_WEB_HOME', env.COSPACE_WEB_HOME) ?? path.join(homedir(), '.cospace', 'webapp'));
}

export function resolveDevelopmentDataHome(env = process.env) {
  return path.resolve(envAbsolutePath('COSPACE_DEV_HOME', env.COSPACE_DEV_HOME) ?? path.join(tmpdir(), 'cospace-local-dev'));
}

export function resolveLegacyDataHome(env = process.env) {
  return path.resolve(envAbsolutePath('COSPACE_WEB_HOME', env.COSPACE_WEB_HOME) ?? path.join(homedir(), '.cospace', 'webapp'));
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
  // The data home selects the profile directory; a relative value would make the
  // profile depend on the caller's working directory.
  if (typeof dataHome !== 'string' || !pathApi.isAbsolute(dataHome)) throw invalidEnvPath('The CoSpace data home');
  const canonicalHome = canonicalPathIncludingMissingSegments(dataHome, pathApi);
  const profile = createHash('sha256').update(canonicalHome).digest('hex').slice(0, 16);
  return pathApi.join(appDataRoot(env, platform, pathApi), 'CoSpace', 'local-server', 'profiles', profile);
}

export const endpointFile = runtimeHome => path.join(runtimeHome, 'endpoint.json');
export const secretFile = runtimeHome => path.join(runtimeHome, 'secrets.json');
