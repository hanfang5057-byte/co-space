/** One-time import of the separate legacy collaboration database. */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const LEGACY_COLLABORATION_ID = 'legacy-collaboration-v1';
const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code, faultDomain: 'core' });
};
const safeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const requiredString = (value: unknown): string => {
  if (typeof value !== 'string') return fail('DATA_MIGRATION_INVALID', 'Expected a text column');
  return value;
};

export function migrateLegacyCollaboration(home: string | null, db: DatabaseSync): void {
  if (!home) return;
  const file = path.join(home, 'collaboration.sqlite');
  if (
    !existsSync(file) ||
    db.prepare('SELECT 1 FROM cospace_migrations WHERE id=?').get(LEGACY_COLLABORATION_ID)
  )
    return;
  const legacy = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
  try {
    const has = (name: string) =>
      Boolean(
        legacy.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name),
      );
    if (!has('collaboration_instructions') || !has('collaboration_operations'))
      fail('DATA_MIGRATION_INVALID', 'Legacy collaboration database has an unsupported schema');
    legacy.exec('BEGIN');
    db.exec('BEGIN IMMEDIATE');
    try {
      if (db.prepare('SELECT 1 FROM cospace_migrations WHERE id=?').get(LEGACY_COLLABORATION_ID)) {
        db.exec('COMMIT');
        legacy.exec('COMMIT');
        return;
      }
      const instructions = legacy
        .prepare('SELECT scope,content,version,updated_at FROM collaboration_instructions')
        .all();
      const operations = legacy
        .prepare('SELECT id,fingerprint,result FROM collaboration_operations')
        .all();
      const putInstruction = db.prepare(
        'INSERT OR IGNORE INTO collaboration_instructions(scope,content,version,updated_at) VALUES(?,?,?,?)',
      );
      const putOperation = db.prepare(
        'INSERT OR IGNORE INTO collaboration_operations(id,fingerprint,result) VALUES(?,?,?)',
      );
      for (const row of instructions) {
        if (!safeInteger(row.version))
          return fail('DATA_MIGRATION_INVALID', 'Invalid legacy collaboration version');
        putInstruction.run(
          requiredString(row.scope),
          requiredString(row.content),
          row.version,
          requiredString(row.updated_at),
        );
      }
      for (const row of operations)
        putOperation.run(
          requiredString(row.id),
          requiredString(row.fingerprint),
          requiredString(row.result),
        );
      db.prepare('INSERT INTO cospace_migrations(id) VALUES(?)').run(LEGACY_COLLABORATION_ID);
      db.exec('COMMIT');
      legacy.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      try {
        legacy.exec('ROLLBACK');
      } catch {}
      throw error;
    }
  } finally {
    legacy.close();
  }
}
