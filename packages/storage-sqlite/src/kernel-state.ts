/** Row-based review storage and markers for the previous aggregate format. */
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import type { ReviewDocument, ReviewTree, ReviewTreeNode } from '@cospace/review-core';
import { assertWritableReviewDocument, assertWritableReviewTreeNode } from '@cospace/review-core';
import { decodeKernelState, isNonNegativeInteger } from './kernel-records.ts';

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

const STORAGE_VERSION = 2;
const stateSchema = `
  CREATE TABLE review_kernel_layout (
    id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL, tree_revision INTEGER NOT NULL
  );
  CREATE TABLE review_kernel_documents (
    id TEXT PRIMARY KEY NOT NULL, position INTEGER NOT NULL, payload TEXT NOT NULL
  );
  CREATE TABLE review_kernel_nodes (
    id TEXT PRIMARY KEY NOT NULL, position INTEGER NOT NULL, payload TEXT NOT NULL
  );
  CREATE TABLE review_kernel_instructions (
    scope TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS review_kernel_operations (
    id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, result TEXT NOT NULL, legacy INTEGER NOT NULL DEFAULT 0
  );`;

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

/** Whether the row-based layout has been installed. */
export function hasKernelRows(db: DatabaseSync): boolean {
  return Boolean(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_kernel_layout'")
      .get(),
  );
}

/** Read the directory revision and reject unknown versions before serving data. */
export function readKernelTreeRevision(db: DatabaseSync): number {
  const row = db.prepare('SELECT version,tree_revision FROM review_kernel_layout WHERE id=1').get();
  if (row?.version !== STORAGE_VERSION || !isNonNegativeInteger(row.tree_revision))
    return fail('UNSUPPORTED_SCHEMA', 'Review storage layout is invalid or unsupported');
  return row.tree_revision;
}

type OrderedTable = 'review_kernel_documents' | 'review_kernel_nodes';
interface OrderedRow {
  id: string;
  position: number;
  payload: string;
}

function syncOrderedRows(
  db: DatabaseSync,
  table: OrderedTable,
  rows: readonly (ReviewDocument | ReviewTreeNode)[],
  previous: readonly OrderedRow[],
) {
  const remaining = new Map(previous.map((row) => [row.id, row]));
  const put = db.prepare(
    `INSERT INTO ${table}(id,position,payload) VALUES(?,?,?)
     ON CONFLICT(id) DO UPDATE SET position=excluded.position,payload=excluded.payload`,
  );
  rows.forEach((row, position) => {
    const prior = remaining.get(row.id);
    remaining.delete(row.id);
    const payload = JSON.stringify(row);
    if (prior?.position !== position || prior.payload !== payload)
      put.run(row.id, position, payload);
  });
  if (!remaining.size) return;
  const remove = db.prepare(`DELETE FROM ${table} WHERE id=?`);
  for (const id of remaining.keys()) remove.run(id);
}

/** Record directory changes inside the caller's write transaction. */
export function syncKernelTree(
  db: DatabaseSync,
  tree: ReviewTree,
  documents: readonly OrderedRow[],
  nodes: readonly OrderedRow[],
) {
  syncOrderedRows(db, 'review_kernel_documents', tree.documents, documents);
  syncKernelNodes(db, tree.treeRevision, tree.nodes, nodes);
}

/** Record directory changes without rewriting untouched document payloads. */
export function syncKernelNodes(
  db: DatabaseSync,
  treeRevision: number,
  nodes: readonly ReviewTreeNode[],
  previous: readonly OrderedRow[],
) {
  syncOrderedRows(db, 'review_kernel_nodes', nodes, previous);
  db.prepare('UPDATE review_kernel_layout SET tree_revision=? WHERE id=1').run(treeRevision);
}

/** Record changes to instruction scopes inside the caller's write transaction. */
export function syncKernelInstructions(
  db: DatabaseSync,
  instructions: Record<string, unknown>,
  previous: ReadonlyMap<string, string>,
) {
  const put = db.prepare(
    `INSERT INTO review_kernel_instructions(scope,payload) VALUES(?,?)
     ON CONFLICT(scope) DO UPDATE SET payload=excluded.payload`,
  );
  for (const [scope, value] of Object.entries(instructions)) {
    const payload = JSON.stringify(value ?? null);
    if (previous.get(scope) !== payload) put.run(scope, payload);
  }
  const remove = db.prepare('DELETE FROM review_kernel_instructions WHERE scope=?');
  for (const scope of previous.keys()) {
    if (!Object.hasOwn(instructions, scope)) remove.run(scope);
  }
}

/** Install validated state inside the caller's write transaction. */
export function installKernelRows(
  db: DatabaseSync,
  state: KernelState,
  legacyOperations: readonly LegacyOperation[] = [],
) {
  if (hasKernelRows(db)) fail('DATA_LAYOUT_MISMATCH', 'Kernel storage is already initialized');
  let validated: KernelState;
  try {
    validated = decodeKernelState(state);
  } catch {
    return fail('DATA_MIGRATION_INVALID', 'Source review state is invalid');
  }
  try {
    for (const document of validated.documents) assertWritableReviewDocument(document);
    for (const node of validated.nodes) assertWritableReviewTreeNode(node);
  } catch {
    return fail('DATA_MIGRATION_INVALID', 'Source review state is not canonical');
  }
  if (
    new Set(validated.documents.map(({ id }) => id)).size !== validated.documents.length ||
    new Set(validated.nodes.map(({ id }) => id)).size !== validated.nodes.length
  )
    fail('DATA_MIGRATION_INVALID', 'Source review state is invalid');
  db.exec(stateSchema);
  db.prepare('INSERT INTO review_kernel_layout(id,version,tree_revision) VALUES(1,?,?)').run(
    STORAGE_VERSION,
    validated.treeRevision,
  );
  syncKernelTree(db, validated, [], []);
  syncKernelInstructions(db, validated.instructions, new Map());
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
  for (const [table, expected] of [
    ['review_kernel_documents', validated.documents.length],
    ['review_kernel_nodes', validated.nodes.length],
    ['review_kernel_instructions', Object.keys(validated.instructions).length],
  ] as const) {
    if (db.prepare(`SELECT count(*) AS n FROM ${table}`).get()?.n !== expected)
      fail('DATA_MIGRATION_INVALID', 'Migrated row counts do not match the source');
  }
}

/** Install the current layout without changing any historic tables. */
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
      'PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL; PRAGMA journal_mode=WAL;',
    );
    db.exec('BEGIN IMMEDIATE');
    try {
      installKernelRows(db, state, legacyOperations);
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }
}
