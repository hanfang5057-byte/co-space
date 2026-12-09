import { mkdirSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

interface ProfileOptions {
  env?: NodeJS.ProcessEnv;
  development?: boolean;
  home?: string;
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

export function resolveAgentDataHome(
  agent: string,
  { env = process.env, development = false, home }: ProfileOptions = {},
): string {
  if (typeof agent !== 'string' || !/^[a-z][a-z0-9-]{0,31}$/.test(agent))
    throw Object.assign(new Error('agent must be a valid profile name'), { code: 'INVALID_INPUT' });
  if (home !== undefined) {
    const value = absolute('home', home);
    if (value === null) throw new Error('home is required');
    return path.resolve(value);
  }
  const override = development
    ? absolute('COSPACE_DEV_HOME', env.COSPACE_DEV_HOME)
    : absolute('COSPACE_WEB_HOME', env.COSPACE_WEB_HOME);
  if (override) return path.resolve(override);
  if (development) return path.join(tmpdir(), `cospace-${agent}-dev`);
  const root = env.HOME || homedir();
  return path.join(root, '.cospace', 'agents', agent);
}
export const resolveDshDataHome = (options?: ProfileOptions): string =>
  resolveAgentDataHome('dsh', options);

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
