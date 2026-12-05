import { mkdir } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';

// A dedicated SQLite transaction is held for the whole service lifetime.
// SQLite's OS-managed file locks are released on process death. Never unlink
// this database: replacing its inode would create two independent locks.
export async function acquireOwnership(directory, name = '.cospace-service-lock.sqlite') {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(directory, name), { timeout: 0 });
  try {
    db.exec('PRAGMA busy_timeout = 0; BEGIN IMMEDIATE');
  } catch (error) {
    db.close();
    if (Number.isInteger(error.errcode) && [5, 6].includes(error.errcode & 255)) {
      throw Object.assign(new Error('Another CoSpace service owns this data profile.'), { code: 'SERVICE_ALREADY_RUNNING' });
    }
    throw error;
  }
  let closed = false;
  return () => { if (!closed) { closed = true; try { db.exec('ROLLBACK'); } finally { db.close(); } } };
}

export const acquireServiceOwnership = dataHome => acquireOwnership(dataHome);
