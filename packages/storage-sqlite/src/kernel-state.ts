/**
 * The aggregate state's schema, marker detection and one-time writer.
 *
 * Both the runtime reader (`review-storage.ts`) and the legacy converter
 * (`kernel-migration.ts`) import this module, so neither has to import the
 * other: the reader owns queries, the converter owns the old rows, and this
 * file owns the new table.
 */
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import type { ReviewTree } from '@cospace/review-core';

/** Persisted kernel aggregate: the tree, the instruction sheet, and a format version. */
export type KernelState = ReviewTree & { instructions: Record<string, unknown>; storageVersion: 1 };

/** A recorded operation carried over from the normalized schema so retries stay idempotent. */
export interface LegacyOperation {
  id: string;
  fingerprint: string;
  result: string;
}

const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code, faultDomain: 'core' });
};

export const stateSchema = `CREATE TABLE IF NOT EXISTS review_kernel_state (id INTEGER PRIMARY KEY CHECK(id=1), payload TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS review_kernel_operations (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL, legacy INTEGER NOT NULL DEFAULT 0);`;

/**
 * Tables the normalized schema owned before the aggregate state replaced them.
 *
 * Any non-empty row means a profile still holds review data in the old layout,
 * so it must be converted before the kernel can serve it.
 */
export const legacyTables = [
  'review_documents',
  'review_suggestions',
  'review_operations',
  'review_changes',
  'space_comments',
  'space_comment_sends',
  'space_comment_completions',
  'space_comment_results',
  'collaboration_instructions',
  'collaboration_operations',
  'space_nodes',
];

/** Whether any table of the normalized layout still holds rows. */
export function hasLegacyData(db: DatabaseSync): boolean {
  for (const name of legacyTables) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name))
      continue;
    if (db.prepare(`SELECT 1 FROM "${name}" LIMIT 1`).get()) return true;
  }
  return false;
}

/** Whether the aggregate state row is already present. */
export function hasKernelState(db: DatabaseSync): boolean {
  if (
    !db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_kernel_state'")
      .get()
  )
    return false;
  return Boolean(db.prepare('SELECT 1 FROM review_kernel_state WHERE id=1').get());
}

/** Write the aggregate state produced by a validated snapshot. */
export function initializeReviewKernelState(
  databasePath: string,
  state: KernelState,
  legacyOperations: LegacyOperation[] = [],
) {
  const db = new DatabaseSync(
    databasePath === ':memory:' ? databasePath : path.resolve(databasePath),
    { timeout: 5000 },
  );
  try {
    db.exec(
      `PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA journal_mode=WAL; ${stateSchema}`,
    );
    db.exec('BEGIN IMMEDIATE');
    try {
      if (db.prepare('SELECT 1 FROM review_kernel_state WHERE id=1').get())
        fail('DATA_LAYOUT_MISMATCH', 'Kernel storage is already initialized');
      db.prepare('INSERT INTO review_kernel_state(id,payload) VALUES(1,?)').run(
        JSON.stringify({ ...state, storageVersion: 1 }),
      );
      const put = db.prepare(
        'INSERT INTO review_kernel_operations(id,fingerprint,result,legacy) VALUES(?,?,?,1)',
      );
      const seen = new Map<string, LegacyOperation>();
      for (const item of legacyOperations) {
        const previous = seen.get(item.id);
        if (previous) {
          if (previous.fingerprint !== item.fingerprint || previous.result !== item.result)
            fail('DATA_MIGRATION_INVALID', 'Conflicting legacy operation records');
          continue;
        }
        seen.set(item.id, item);
        put.run(item.id, item.fingerprint, item.result);
      }
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw error;
    }
  } finally {
    db.close();
  }
}
