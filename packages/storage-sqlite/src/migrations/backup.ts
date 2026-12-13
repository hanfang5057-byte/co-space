/** Verified pre-migration backup of the original SQLite file. */
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

const fail = (code: string, message: string, details: Record<string, unknown> = {}): never => {
  throw Object.assign(new Error(message), { code, faultDomain: 'core', details });
};
const hasTable = (db: DatabaseSync, name: string): boolean =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));

export function makePreMigrationBackup(
  db: DatabaseSync,
  databasePath: string | null,
  suffix = 'pre-v3',
): void {
  if (!databasePath || databasePath === ':memory:' || !existsSync(databasePath)) return;
  const backupPath = `${databasePath}.${suffix}.bak`;
  if (existsSync(backupPath)) {
    const backup = new DatabaseSync(backupPath, { readOnly: true, timeout: 5000 });
    try {
      if (backup.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok')
        fail('DATA_MIGRATION_INVALID', `Existing ${suffix} backup failed integrity validation`, {
          backupPath,
        });
      const count = (connection: DatabaseSync, table: string): number =>
        hasTable(connection, table)
          ? Number(connection.prepare(`SELECT count(*) AS n FROM "${table}"`).get()?.n ?? 0)
          : 0;
      const sourceCounts = ['review_documents', 'review_suggestions', 'space_comments'].map(
        (table) => count(db, table),
      );
      const backupCounts = ['review_documents', 'review_suggestions', 'space_comments'].map(
        (table) => count(backup, table),
      );
      if (sourceCounts.some((value, index) => value !== backupCounts[index]))
        fail(
          'DATA_MIGRATION_INVALID',
          `Existing ${suffix} backup row counts do not match the source database`,
          { backupPath },
        );
    } finally {
      backup.close();
    }
    return;
  }
  const escaped = backupPath.replaceAll("'", "''");
  // Run VACUUM on a separate connection. The caller holds BEGIN IMMEDIATE so
  // concurrent migrators cannot race to create or inspect a partial backup.
  const source = new DatabaseSync(databasePath, { timeout: 5000 });
  try {
    source.exec('PRAGMA busy_timeout=5000');
    source.exec(`VACUUM INTO '${escaped}'`);
  } catch (error) {
    if (!existsSync(backupPath)) throw error;
  } finally {
    source.close();
  }
  const backup = new DatabaseSync(backupPath, { readOnly: true, timeout: 5000 });
  try {
    if (backup.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok')
      fail('DATA_MIGRATION_INVALID', `${suffix} backup failed integrity validation`, {
        backupPath,
      });
    const count = (connection: DatabaseSync, table: string): number =>
      hasTable(connection, table)
        ? Number(connection.prepare(`SELECT count(*) AS n FROM "${table}"`).get()?.n ?? 0)
        : 0;
    const sourceCounts = ['review_documents', 'review_suggestions', 'space_comments'].map((table) =>
      count(db, table),
    );
    const backupCounts = ['review_documents', 'review_suggestions', 'space_comments'].map((table) =>
      count(backup, table),
    );
    if (sourceCounts.some((count, index) => count !== backupCounts[index]))
      fail(
        'DATA_MIGRATION_INVALID',
        `${suffix} backup row counts do not match the source database`,
        { backupPath },
      );
  } finally {
    backup.close();
  }
}
