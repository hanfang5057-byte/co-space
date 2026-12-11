import { existsSync, mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { createHash } from 'node:crypto';

interface ProfileOptions {
  env?: NodeJS.ProcessEnv;
  development?: boolean;
  home?: string;
}

/** Which input chose the data home, so a surprising location can be traced. */
export type DataHomeSource =
  'config' | 'env:COSPACE_DEV_HOME' | 'env:COSPACE_WEB_HOME' | 'development' | 'default';

/** A resolved data home together with the input that produced it. */
export interface ResolvedDataHome {
  /** Absolute directory that holds the profile database. */
  directory: string;
  /** Input that selected `directory`. */
  source: DataHomeSource;
  /** Whether an explicit override chose the location instead of the default. */
  overridden: boolean;
}
const absolute = (name: string, value: unknown): string | null => {
  if (value === undefined) return null;
  if (
    typeof value !== 'string' ||
    !value ||
    value !== value.trim() ||
    value.startsWith('~') ||
    !path.isAbsolute(value)
  )
    throw Object.assign(new Error(`${name} must be an absolute path`), { code: 'INVALID_INPUT' });
  return value;
};

/**
 * Resolve an agent's data home and keep the input that produced it.
 *
 * The source matters: when a stale environment variable points the plugin at
 * another profile, the only way to notice is to record which input won.
 */
export function resolveDataHome(
  agent: string,
  { env = process.env, development = false, home }: ProfileOptions = {},
): ResolvedDataHome {
  if (typeof agent !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(agent))
    throw Object.assign(new Error('agent must be a valid profile name'), { code: 'INVALID_INPUT' });
  if (home !== undefined) {
    const value = absolute('home', home);
    if (value === null) throw new Error('home is required');
    return { directory: path.resolve(value), source: 'config', overridden: true };
  }
  const override = development
    ? absolute('COSPACE_DEV_HOME', env.COSPACE_DEV_HOME)
    : absolute('COSPACE_WEB_HOME', env.COSPACE_WEB_HOME);
  if (override)
    return {
      directory: path.resolve(override),
      source: development ? 'env:COSPACE_DEV_HOME' : 'env:COSPACE_WEB_HOME',
      overridden: true,
    };
  if (development)
    return {
      directory: path.join(tmpdir(), `cospace-${agent}-dev`),
      source: 'development',
      overridden: false,
    };
  const root = env.HOME || homedir();
  return {
    directory: path.join(root, '.cospace', 'agents', agent),
    source: 'default',
    overridden: false,
  };
}
export function resolveAgentDataHome(agent: string, options: ProfileOptions = {}): string {
  return resolveDataHome(agent, options).directory;
}
export const resolveDshDataHome = (options?: ProfileOptions): string =>
  resolveDataHome('dsh', options).directory;
export const resolveDshDataHomeDetails = (options?: ProfileOptions): ResolvedDataHome =>
  resolveDataHome('dsh', options);

/** Safe-to-record summary of the resolved home. */
export interface DataHomeSummary {
  /** Input that selected the directory. */
  source: DataHomeSource;
  /** Whether an override chose the location. */
  overridden: boolean;
  /** Whether the directory sits outside the account's home directory. */
  outsideHome: boolean;
  /** Whether the directory existed when the profile started. */
  exists: boolean;
  /** Opaque digest of the directory; the path itself is never recorded. */
  profileId: string;
}

/**
 * Reduce a resolved home to fields that are safe to record.
 *
 * The directory itself never leaves the process: a profile path can name the
 * person, a project, or a temporary experiment. A short digest still lets two
 * runs be compared, and `outsideHome` flags the case that caused a workspace to
 * open someone else's database.
 */
export function describeDataHome(
  resolved: ResolvedDataHome,
  {
    env = process.env,
    exists,
  }: { env?: NodeJS.ProcessEnv; exists?: (value: string) => boolean } = {},
): DataHomeSummary {
  const root = env.HOME || homedir();
  const relative = path.relative(root, resolved.directory);
  const outsideHome = relative.startsWith('..') || path.isAbsolute(relative);
  return {
    source: resolved.source,
    overridden: resolved.overridden,
    outsideHome,
    exists: (exists ?? existsSync)(resolved.directory),
    profileId: createHash('sha256').update(resolved.directory).digest('hex').slice(0, 16),
  };
}

/** Hold one OS SQLite write lock for the whole DSH plugin lifetime. */
export function acquireProfileOwnership(directory: string): () => void {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(directory, '.cospace-service-lock.sqlite'), { timeout: 0 });
  try {
    db.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');
  } catch (error) {
    db.close();
    const code =
      error instanceof Error && 'errcode' in error && typeof error.errcode === 'number'
        ? error.errcode
        : null;
    if (code !== null && [5, 6].includes(code & 255))
      throw Object.assign(new Error('Another CoSpace DSH session owns this data profile.'), {
        code: 'SERVICE_ALREADY_RUNNING',
      });
    throw error;
  }
  let closed = false;
  return () => {
    if (closed) return;
    closed = true;
    try {
      db.exec('ROLLBACK');
    } finally {
      db.close();
    }
  };
}
