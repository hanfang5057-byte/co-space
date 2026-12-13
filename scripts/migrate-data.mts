#!/usr/bin/env node
/** Unified offline data migration entry point. DSH is retained as one legacy source adapter. */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readDataLayout, DATA_LAYOUT_VERSION } from '../packages/storage-sqlite/src/data-layout.ts';
import { readDataState } from '../packages/storage-sqlite/src/data-state.ts';
import { migrateDatabase } from '../packages/storage-sqlite/src/migrations/index.ts';
import { resolveAgentDataHome, acquireProfileOwnership } from '../packages/profile/index.ts';

const args = process.argv.slice(2);
const value = (name: string): string | null => {
  const i = args.indexOf(name);
  return i < 0 ? null : args[i + 1] || null;
};
const sourceType = value('--from') || 'dsh';
if (!['dsh', 'shared'].includes(sourceType)) {
  console.error(`Unsupported migration source: ${sourceType}`);
  process.exit(2);
}
const agent = value('--agent') || (sourceType === 'dsh' ? 'dsh' : null);
if (!agent && !value('--target')) {
  console.error('Choose a target with --agent <agent> or --target <absolute-path>.');
  process.exit(2);
}
const sourceHome = path.resolve(
  value('--source') ||
    (sourceType === 'shared'
      ? path.join(homedir(), '.cospace', 'webapp')
      : process.env.DSH_SPACE_HOME ||
        path.join(process.env.DSH_HOME || path.join(homedir(), '.dsh'), 'space')),
);
const targetHome = path.resolve(value('--target') || resolveAgentDataHome(agent ?? 'dsh'));
const sourceDb = path.join(sourceHome, 'review.sqlite'),
  targetDb = path.join(targetHome, 'review.sqlite');
const fail = (message: string): never => {
  throw new Error(message);
};
const sqlPath = (file: string): string => `'${file.replaceAll("'", "''")}'`;
const backup = (file: string, label: string): string => {
  const out = `${file}.${label}-${new Date().toISOString().replaceAll(':', '-')}-${randomUUID().slice(0, 8)}.bak`;
  const db = new DatabaseSync(file);
  try {
    db.exec(`VACUUM INTO ${sqlPath(out)}`);
  } finally {
    db.close();
  }
  const check = new DatabaseSync(out, { readOnly: true });
  try {
    if (check.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok')
      fail('Backup integrity check failed');
  } finally {
    check.close();
  }
  return out;
};
/**
 * Bring one database to the current normalized layout without the retired
 * service. The runtime converts normalized rows to kernel rows on open; this
 * script only needs the tables the import copies between.
 */
const initializeDatabase = (file: string, home: string): void => {
  const db = new DatabaseSync(file);
  try {
    migrateDatabase(db, home, { journalMode: true, databasePath: file });
  } finally {
    db.close();
  }
};
const tables = [
  'review_documents',
  'review_operations',
  'review_changes',
  'review_suggestions',
  'space_comments',
  'space_comment_sends',
  'space_comment_completions',
  'space_comment_results',
  'collaboration_instructions',
  'collaboration_operations',
  'space_nodes',
];
const temporary = mkdtempSync(path.join(tmpdir(), 'cospace-dsh-import-'));
let sourceBackup, targetBackup, releaseTarget;
try {
  if (sourceHome === targetHome) fail('Source and target data homes are identical.');
  if (!existsSync(sourceDb)) fail('No review.sqlite was found at the selected source.');
  // Importing normalized rows into a profile that already holds the aggregate
  // state used to "succeed" while the runtime never read a single imported row.
  // Refuse the combinations this tool cannot make meaningful instead.
  const sourceState = readDataState(sourceDb);
  if (sourceState.representation === 'kernel' || sourceState.representation === 'aggregate')
    fail(
      'The source profile already uses the current data layout; move the profile directory or open it where it is.',
    );
  const targetRepresentation = readDataState(targetDb).representation;
  if (targetRepresentation === 'kernel' || targetRepresentation === 'aggregate')
    fail(
      'The target profile already uses the current data layout; importing normalized rows would not be read.',
    );
  const sourceLayout = readDataLayout(sourceHome);
  if (sourceLayout > DATA_LAYOUT_VERSION)
    fail(
      `Legacy database layout ${sourceLayout} is newer than supported layout ${DATA_LAYOUT_VERSION}.`,
    );
  mkdirSync(targetHome, { recursive: true, mode: 0o700 });
  if (realpathSync(sourceHome) === realpathSync(targetHome))
    fail('Source and target data homes are identical.');
  // Import owns the target for its entire lifetime, just like the daemon.
  // A live source is snapshotted by SQLite's VACUUM INTO without altering it.
  releaseTarget = acquireProfileOwnership(targetHome);
  sourceBackup = backup(sourceDb, 'pre-cospace-import');
  const stagedHome = path.join(temporary, 'source');
  mkdirSync(stagedHome);
  const stagedDb = path.join(stagedHome, 'review.sqlite');
  const snapshot = new DatabaseSync(sourceBackup, { readOnly: true });
  try {
    snapshot.exec(`VACUUM INTO ${sqlPath(stagedDb)}`);
  } finally {
    snapshot.close();
  }
  initializeDatabase(stagedDb, stagedHome);
  if (existsSync(targetDb)) {
    const targetLayout = readDataLayout(targetHome);
    if (targetLayout > DATA_LAYOUT_VERSION)
      fail(
        `Target database layout ${targetLayout} is newer than supported layout ${DATA_LAYOUT_VERSION}.`,
      );
    targetBackup = backup(targetDb, 'pre-dsh-import');
    initializeDatabase(targetDb, targetHome);
  } else {
    initializeDatabase(targetDb, targetHome);
  }
  const destination = new DatabaseSync(targetDb);
  try {
    destination.exec(`ATTACH DATABASE ${sqlPath(stagedDb)} AS legacy`);
    destination.exec('PRAGMA foreign_keys=OFF; BEGIN IMMEDIATE');
    try {
      for (const table of tables) {
        const cols = destination.prepare(`PRAGMA legacy.table_info('${table}')`).all() as Array<{
          name: string;
          pk: number;
        }>;
        if (!cols.length) continue;
        const keys = cols
          .filter((c) => c.pk > 0)
          .sort((a, b) => a.pk - b.pk)
          .map((c) => c.name);
        if (!keys.length) fail(`Cannot safely import table ${table} without a primary key.`);
        const collision = keys.map((k) => `t."${k}"=s."${k}"`).join(' AND ');
        const difference = cols.map((c) => `t."${c.name}" IS NOT s."${c.name}"`).join(' OR ');
        const conflict = destination
          .prepare(
            `SELECT 1 FROM main."${table}" t JOIN legacy."${table}" s ON ${collision} WHERE ${difference} LIMIT 1`,
          )
          .get();
        if (conflict)
          fail(
            `Import conflict in ${table}; no records were changed. Resolve duplicate IDs and retry.`,
          );
        const names = cols.map((c) => `"${c.name}"`).join(',');
        destination.exec(
          `INSERT INTO main."${table}" (${names}) SELECT ${names} FROM legacy."${table}" s WHERE NOT EXISTS (SELECT 1 FROM main."${table}" t WHERE ${keys.map((k) => `t."${k}"=s."${k}"`).join(' AND ')})`,
        );
      }
      destination.exec(
        "UPDATE main.space_tree_meta SET value=MAX(value,COALESCE((SELECT value FROM legacy.space_tree_meta WHERE key='tree_revision'),0)) WHERE key='tree_revision'",
      );
      destination.exec(
        `INSERT OR IGNORE INTO cospace_migrations SELECT * FROM legacy.cospace_migrations`,
      );
      const violations = destination.prepare('PRAGMA foreign_key_check').all();
      if (violations.length)
        fail('Imported data violates database relations; no records were changed.');
      destination.exec('COMMIT');
    } catch (error) {
      try {
        destination.exec('ROLLBACK');
      } catch {}
      throw error;
    }
    const integrity = destination.prepare('PRAGMA integrity_check').get()?.integrity_check;
    if (integrity !== 'ok')
      fail(
        'Imported target failed SQLite integrity_check. Restore the pre-import backup before retrying.',
      );
    const count = destination
      .prepare('SELECT COUNT(*) AS count FROM review_documents')
      .get()?.count;
    console.log(
      JSON.stringify({
        status: 'imported',
        sourceType,
        documents: count,
        sourceBackup,
        targetBackup: targetBackup || null,
        sourcePreserved: true,
      }),
    );
  } finally {
    destination.close();
  }
} catch (error: unknown) {
  console.error(
    `Data import failed: ${error instanceof Error ? error.message : 'unexpected failure'}`,
  );
  if (sourceBackup) console.error(`Source backup: ${sourceBackup}`);
  if (targetBackup) console.error(`Target backup: ${targetBackup}`);
  process.exitCode = 1;
} finally {
  releaseTarget?.();
  rmSync(temporary, { recursive: true, force: true });
}
