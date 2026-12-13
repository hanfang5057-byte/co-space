import { safeErrorCode, safeFaultDomain } from '../../../diagnostics/src/index.ts';
import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import {
  COMMENT_PROCESSING_STATUSES,
  COMMENT_STATUSES,
  SUGGESTION_STATUSES,
} from '@cospace/review-core';
import { DATA_LAYOUT_VERSION } from '../data-layout.ts';
import { makePreMigrationBackup } from './backup.ts';
import { migrateLegacyCollaboration } from './collaboration.ts';
import { createRevisionTriggers, installReviewSchema } from './schema.ts';

/** Schema consumed by the normalized-to-kernel converter. */
export const REVIEW_SCHEMA = 'markdown-text-v4';
const DATA_LAYOUT = DATA_LAYOUT_VERSION;
const MIGRATION_ID = 'sqlite-schema-v4';
type MigrationDiagnosticSink = (event: string, fields?: Record<string, unknown>) => void;
// Legacy database rows are untrusted values at the migration boundary. They are
// validated before any row is copied into the current schema.
type MigrationRow = Record<string, SQLOutputValue>;
interface MigrationSnapshot {
  review_documents: MigrationRow[];
  review_suggestions: MigrationRow[];
  review_operations: MigrationRow[];
  review_changes: MigrationRow[];
  space_comments: MigrationRow[];
  space_comment_sends: MigrationRow[];
  space_comment_completions: MigrationRow[];
  space_comment_results: MigrationRow[];
  collaboration_instructions: MigrationRow[];
  collaboration_operations: MigrationRow[];
  space_nodes: MigrationRow[];
  space_tree_meta: MigrationRow[];
  cospace_migrations: MigrationRow[];
  space_comment_processing?: MigrationRow[];
  [table: string]: MigrationRow[] | undefined;
}
const fail = (code: string, message: string, details: Record<string, unknown> = {}): never => {
  throw Object.assign(new Error(message), { code, details });
};
const safeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value);
const includesStatus = <T extends readonly string[]>(
  statuses: T,
  value: string,
): value is T[number] => statuses.some((status) => status === value);
const requiredString = (value: SQLOutputValue | undefined): string => {
  if (typeof value !== 'string') return fail('DATA_MIGRATION_INVALID', 'Expected a text value');
  return value;
};
const tables = new Set([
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
  'space_tree_meta',
]);

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function rows(db: DatabaseSync, name: string): MigrationRow[] {
  return hasTable(db, name) ? db.prepare(`SELECT * FROM "${name}"`).all() : [];
}

function pick(row: MigrationRow, key: string, fallback: SQLOutputValue): SQLOutputValue {
  const value = row[key];
  return value === undefined || value === null ? fallback : value;
}

function validateSuggestionIds(value: string, details: Record<string, unknown>): void {
  let suggestionIds;
  try {
    suggestionIds = JSON.parse(value);
  } catch {
    fail('DATA_MIGRATION_INVALID', 'Comment suggestion IDs are not valid JSON', details);
  }
  if (!Array.isArray(suggestionIds) || suggestionIds.some((id) => !safeInteger(id) || id <= 0))
    fail('DATA_MIGRATION_INVALID', 'Comment suggestion IDs are invalid', details);
}

function verifySource(db: DatabaseSync, sourceVersion: string, snapshot: MigrationSnapshot): void {
  const documents = new Set(snapshot.review_documents.map((row) => row.id));
  const comments = new Map(snapshot.space_comments.map((row) => [row.id, row.doc_id]));
  const sends = new Set(snapshot.space_comment_sends.map((row) => row.id));
  const checkDoc = (table: string, row: MigrationRow) => {
    if (!documents.has(row.doc_id))
      fail('DATA_MIGRATION_INVALID', `${table} row references a missing document`, {
        table,
        id: row.id ?? row.comment_id,
        docId: row.doc_id,
      });
  };
  for (const row of snapshot.review_documents)
    if (
      typeof row.id !== 'string' ||
      !safeInteger(row.version) ||
      row.version < 0 ||
      typeof row.content !== 'string'
    )
      fail('DATA_MIGRATION_INVALID', 'Invalid document row', { id: row.id });
  for (const row of snapshot.review_suggestions) {
    checkDoc('review_suggestions', row);
    if (
      typeof row.status !== 'string' ||
      !includesStatus(SUGGESTION_STATUSES, row.status) ||
      !safeInteger(row.base_version) ||
      row.base_version < 0 ||
      !safeInteger(row.from_pos) ||
      row.from_pos < 0 ||
      !safeInteger(row.to_pos) ||
      row.to_pos < row.from_pos ||
      !safeInteger(row.created_order) ||
      row.created_order <= 0
    )
      fail('DATA_MIGRATION_INVALID', 'Invalid suggestion row', { id: row.id });
  }
  for (const row of snapshot.review_changes) {
    checkDoc('review_changes', row);
    const suggestionOrder = pick(row, 'suggestion_order', 0);
    if (
      !safeInteger(row.version) ||
      row.version <= 0 ||
      !safeInteger(row.from_pos) ||
      row.from_pos < 0 ||
      !safeInteger(row.to_pos) ||
      row.to_pos < row.from_pos ||
      !safeInteger(row.inserted_length) ||
      row.inserted_length < 0 ||
      !safeInteger(suggestionOrder) ||
      suggestionOrder < 0
    )
      fail('DATA_MIGRATION_INVALID', 'Invalid change mapping row', {
        docId: row.doc_id,
        version: row.version,
      });
  }
  for (const row of snapshot.space_comments) {
    checkDoc('space_comments', row);
    if (
      typeof row.status !== 'string' ||
      !includesStatus(COMMENT_STATUSES, row.status) ||
      !safeInteger(row.from_pos) ||
      row.from_pos < 0 ||
      !safeInteger(row.to_pos) ||
      row.to_pos <= row.from_pos ||
      !safeInteger(row.doc_version) ||
      row.doc_version < 0 ||
      !row.quote ||
      !row.body
    )
      fail('DATA_MIGRATION_INVALID', 'Invalid comment row', { id: row.id });
    if (typeof row.request_id === 'string' && !sends.has(row.request_id))
      fail('DATA_MIGRATION_INVALID', 'Comment references a missing send operation', {
        id: row.id,
        requestId: row.request_id,
      });
  }
  for (const name of ['space_comment_sends', 'space_comment_completions'])
    for (const row of snapshot[name] ?? []) checkDoc(name, row);
  for (const row of snapshot.space_comment_sends)
    if (
      typeof row.status !== 'string' ||
      !['sending', 'sent', 'failed', 'unknown'].includes(row.status)
    )
      fail('DATA_MIGRATION_INVALID', 'Invalid comment send status', {
        id: row.id,
        status: row.status,
      });
  for (const row of snapshot.space_comment_results) {
    checkDoc('space_comment_results', row);
    if (comments.get(row.comment_id) !== row.doc_id)
      fail('DATA_MIGRATION_INVALID', 'Comment result references a missing or different comment', {
        commentId: row.comment_id,
        docId: row.doc_id,
      });
    if (typeof row.suggestion_ids !== 'string')
      fail('DATA_MIGRATION_INVALID', 'Comment suggestion IDs are invalid', {
        commentId: row.comment_id,
      });
    validateSuggestionIds(requiredString(row.suggestion_ids), { commentId: row.comment_id });
    if (
      row.status !== undefined &&
      (typeof row.status !== 'string' || !includesStatus(COMMENT_PROCESSING_STATUSES, row.status))
    )
      fail('DATA_MIGRATION_INVALID', 'Invalid comment processing status', {
        commentId: row.comment_id,
        status: row.status,
      });
  }
  for (const row of snapshot.collaboration_instructions)
    if (
      typeof row.scope !== 'string' ||
      typeof row.content !== 'string' ||
      !safeInteger(row.version) ||
      row.version < 0
    )
      fail('DATA_MIGRATION_INVALID', 'Invalid collaboration instruction row', { scope: row.scope });
  if (sourceVersion === 'markdown-text-v1') {
    for (const row of snapshot.review_suggestions) {
      row.author ??= 'Agent';
      row.created_at ??= '';
      row.explanation ??= '';
    }
    for (const row of snapshot.review_documents) {
      row.created_at ??= '';
      row.updated_at ??= '';
    }
    for (const row of snapshot.space_comments) {
      row.context_before ??= '';
      row.context_after ??= '';
      row.created_at ??= null;
    }
  }
  const uniqueOrders = new Set();
  for (const row of snapshot.review_suggestions) {
    const key = `${row.doc_id}\u0000${row.created_order}`;
    if (uniqueOrders.has(key))
      fail('DATA_MIGRATION_INVALID', 'Duplicate suggestion order within a document', {
        docId: row.doc_id,
        order: row.created_order,
      });
    uniqueOrders.add(key);
  }
}

function snapshotTables(db: DatabaseSync): MigrationSnapshot {
  const snapshot: MigrationSnapshot = {
    review_documents: rows(db, 'review_documents'),
    review_suggestions: rows(db, 'review_suggestions'),
    review_operations: rows(db, 'review_operations'),
    review_changes: rows(db, 'review_changes'),
    space_comments: rows(db, 'space_comments'),
    space_comment_sends: rows(db, 'space_comment_sends'),
    space_comment_completions: rows(db, 'space_comment_completions'),
    space_comment_results: rows(db, 'space_comment_results'),
    collaboration_instructions: rows(db, 'collaboration_instructions'),
    collaboration_operations: rows(db, 'collaboration_operations'),
    space_nodes: rows(db, 'space_nodes'),
    space_tree_meta: rows(db, 'space_tree_meta'),
    cospace_migrations: [],
  };
  snapshot.cospace_migrations = hasTable(db, 'cospace_migrations')
    ? rows(db, 'cospace_migrations')
    : [];
  if (hasTable(db, 'space_comment_processing'))
    snapshot.space_comment_processing = rows(db, 'space_comment_processing');
  return snapshot;
}

function migrateLegacyProcessing(snapshot: MigrationSnapshot): void {
  for (const row of snapshot.space_comment_processing ?? []) {
    const commentId = requiredString(row.comment_id);
    const docId = requiredString(row.doc_id);
    const suggestionIds = requiredString(row.suggestion_ids);
    const operationId = requiredString(row.operation_id);
    const updatedAt = requiredString(row.updated_at);
    const legacyStatus = requiredString(row.status);
    const comment = snapshot.space_comments.find(
      (item) => item.id === commentId && item.doc_id === docId,
    );
    if (!comment)
      return fail(
        'DATA_MIGRATION_INVALID',
        'Legacy comment processing row has no matching comment',
        { commentId, docId },
      );
    if (!['processed', 'needs_clarification'].includes(legacyStatus))
      fail('DATA_MIGRATION_INVALID', 'Unknown legacy comment processing status', {
        commentId,
        status: legacyStatus,
      });
    if (typeof row.suggestion_ids !== 'string')
      fail('DATA_MIGRATION_INVALID', 'Comment suggestion IDs are invalid', {
        commentId: row.comment_id,
      });
    validateSuggestionIds(suggestionIds, { commentId });
    const status =
      legacyStatus === 'processed'
        ? 'processed'
        : legacyStatus === 'needs_clarification'
          ? 'needs_clarification'
          : 'pending';
    if (status === 'processed') comment.status = 'processed';
    snapshot.space_comment_results.push({
      comment_id: commentId,
      doc_id: docId,
      suggestion_ids: suggestionIds,
      operation_id: operationId,
      updated_at: updatedAt,
      status,
      reason: row.reason ?? null,
    });
  }
}

function restoreRows(db: DatabaseSync, snapshot: MigrationSnapshot): void {
  const insert = (table: string, columns: string[], row: MigrationRow) =>
    db
      .prepare(
        `INSERT INTO "${table}" (${columns.join(',')}) VALUES (${columns.map(() => '?').join(',')})`,
      )
      .run(...columns.map((column) => pick(row, column, null)));
  for (const row of snapshot.review_documents)
    insert(
      'review_documents',
      ['id', 'version', 'content', 'created_at', 'updated_at', 'ui_revision'],
      {
        ...row,
        created_at: pick(row, 'created_at', ''),
        updated_at: pick(row, 'updated_at', ''),
        ui_revision: pick(row, 'ui_revision', 0),
      },
    );
  // Tree tables are restored after the document rows they reference.
  for (const row of snapshot.review_suggestions)
    insert(
      'review_suggestions',
      [
        'id',
        'doc_id',
        'status',
        'base_version',
        'from_pos',
        'to_pos',
        'expected',
        'replacement',
        'before_context',
        'after_context',
        'created_order',
        'author',
        'created_at',
        'explanation',
      ],
      {
        ...row,
        author: pick(row, 'author', 'Agent'),
        created_at: pick(row, 'created_at', ''),
        explanation: pick(row, 'explanation', ''),
      },
    );
  for (const row of snapshot.review_operations)
    insert('review_operations', ['id', 'fingerprint', 'result'], row);
  for (const row of snapshot.review_changes)
    insert(
      'review_changes',
      ['doc_id', 'version', 'from_pos', 'to_pos', 'inserted_length', 'suggestion_order'],
      { ...row, suggestion_order: pick(row, 'suggestion_order', 0) },
    );
  for (const row of snapshot.space_comment_sends)
    insert(
      'space_comment_sends',
      ['id', 'fingerprint', 'session_id', 'doc_id', 'payload', 'status', 'error'],
      row,
    );
  for (const row of snapshot.space_comments)
    insert(
      'space_comments',
      [
        'id',
        'doc_id',
        'quote',
        'body',
        'from_pos',
        'to_pos',
        'doc_version',
        'status',
        'request_id',
        'context_before',
        'context_after',
        'created_at',
      ],
      {
        ...row,
        request_id: pick(row, 'request_id', null),
        context_before: pick(row, 'context_before', ''),
        context_after: pick(row, 'context_after', ''),
        created_at: pick(row, 'created_at', null),
      },
    );
  for (const row of snapshot.space_comment_completions)
    insert(
      'space_comment_completions',
      ['id', 'fingerprint', 'doc_id', 'result', 'created_at'],
      row,
    );
  for (const row of snapshot.space_comment_results)
    insert(
      'space_comment_results',
      ['comment_id', 'doc_id', 'suggestion_ids', 'operation_id', 'updated_at', 'status', 'reason'],
      { ...row, status: pick(row, 'status', 'processed'), reason: pick(row, 'reason', null) },
    );
  for (const row of snapshot.collaboration_instructions)
    insert('collaboration_instructions', ['scope', 'content', 'version', 'updated_at'], row);
  for (const row of snapshot.collaboration_operations)
    insert('collaboration_operations', ['id', 'fingerprint', 'result'], row);
  if (snapshot.space_nodes?.length)
    for (const row of snapshot.space_nodes)
      insert(
        'space_nodes',
        [
          'id',
          'kind',
          'parent_id',
          'sort_order',
          'folder_name',
          'document_id',
          'created_at',
          'updated_at',
        ],
        row,
      );
  if (snapshot.space_tree_meta?.length)
    for (const row of snapshot.space_tree_meta) insert('space_tree_meta', ['key', 'value'], row);
  for (const row of snapshot.cospace_migrations ?? [])
    db.prepare('INSERT OR IGNORE INTO cospace_migrations(id) VALUES(?)').run(
      requiredString(row.id),
    );
}

function migrateReviewSchema(
  db: DatabaseSync,
  databasePath: string | null,
  diagnostics: MigrationDiagnosticSink = () => {},
): void {
  const hasDocuments = hasTable(db, 'review_documents');
  const hasMeta = hasTable(db, 'space_meta');
  const version = hasMeta
    ? db.prepare("SELECT value FROM space_meta WHERE key='schema'").get()?.value
    : null;
  const supported = ['markdown-text-v1', 'markdown-text-v2', 'markdown-text-v3', REVIEW_SCHEMA];
  if ((hasDocuments || hasMeta) && (typeof version !== 'string' || !supported.includes(version))) {
    fail(
      'UNSUPPORTED_SCHEMA',
      'Unmarked or unsupported review database; original data was preserved',
      { schema: version ?? null },
    );
  }
  const oldLayoutValue = hasTable(db, 'cospace_data_layout')
    ? db.prepare('SELECT version FROM cospace_data_layout WHERE id=1').get()?.version
    : null;
  const oldLayout = typeof oldLayoutValue === 'number' ? oldLayoutValue : Number.NaN;
  if (hasTable(db, 'cospace_data_layout') && (!Number.isInteger(oldLayout) || oldLayout < 1))
    fail('DATA_LAYOUT_MISMATCH', 'Invalid CoSpace data layout marker');
  if (Number.isInteger(oldLayout) && oldLayout > DATA_LAYOUT)
    fail('DATA_LAYOUT_MISMATCH', 'CoSpace data was created by a newer runtime');
  if (version === REVIEW_SCHEMA && Number(oldLayout) === DATA_LAYOUT) {
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!hasTable(db, 'space_nodes'))
        db.exec(
          "CREATE TABLE space_nodes (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('folder','document')), parent_id TEXT REFERENCES space_nodes(id) ON DELETE RESTRICT, sort_order INTEGER NOT NULL CHECK(sort_order >= 0), folder_name TEXT, document_id TEXT UNIQUE REFERENCES review_documents(id) ON DELETE RESTRICT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, CHECK((kind='folder' AND folder_name IS NOT NULL AND document_id IS NULL) OR (kind='document' AND folder_name IS NULL AND document_id IS NOT NULL))); CREATE INDEX space_nodes_parent_order_idx ON space_nodes(parent_id,sort_order,id);",
        );
      if (!hasTable(db, 'space_tree_meta'))
        db.exec(
          "CREATE TABLE space_tree_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL); INSERT INTO space_tree_meta(key,value) VALUES('tree_revision',0);",
        );
      db.prepare(
        "INSERT OR IGNORE INTO space_tree_meta(key,value) VALUES('tree_revision',0)",
      ).run();
      if (!db.prepare('SELECT 1 FROM space_nodes LIMIT 1').get()) {
        const docs = db
          .prepare(
            "SELECT id,created_at,updated_at FROM review_documents ORDER BY COALESCE(NULLIF(updated_at,''),NULLIF(created_at,'')) DESC,rowid DESC",
          )
          .all();
        const put = db.prepare("INSERT INTO space_nodes VALUES(?,'document',NULL,?,NULL,?,?,?)");
        docs.forEach((row, index) =>
          put.run(
            `document:${requiredString(row.id)}`,
            index,
            requiredString(row.id),
            typeof row.created_at === 'string' ? row.created_at : new Date(0).toISOString(),
            typeof row.updated_at === 'string'
              ? row.updated_at
              : typeof row.created_at === 'string'
                ? row.created_at
                : new Date(0).toISOString(),
          ),
        );
      }
      db.exec(
        "CREATE INDEX IF NOT EXISTS review_operations_document_idx ON review_operations(CASE WHEN json_valid(result) THEN CASE WHEN json_type(result,'$.content')='text' THEN json_extract(result,'$.id') END END)",
      );
      db.exec('COMMIT');
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw error;
    }
    return;
  }
  db.exec('BEGIN IMMEDIATE');
  try {
    const lockedVersion = hasTable(db, 'space_meta')
      ? db.prepare("SELECT value FROM space_meta WHERE key='schema'").get()?.value
      : null;
    const lockedLayout = hasTable(db, 'cospace_data_layout')
      ? db.prepare('SELECT version FROM cospace_data_layout WHERE id=1').get()?.version
      : null;
    if (lockedVersion === REVIEW_SCHEMA && Number(lockedLayout) === DATA_LAYOUT) {
      if (!hasTable(db, 'space_nodes'))
        db.exec(
          "CREATE TABLE space_nodes (id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('folder','document')), parent_id TEXT REFERENCES space_nodes(id) ON DELETE RESTRICT, sort_order INTEGER NOT NULL CHECK(sort_order >= 0), folder_name TEXT, document_id TEXT UNIQUE REFERENCES review_documents(id) ON DELETE RESTRICT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, CHECK((kind='folder' AND folder_name IS NOT NULL AND document_id IS NULL) OR (kind='document' AND folder_name IS NULL AND document_id IS NOT NULL))); CREATE INDEX space_nodes_parent_order_idx ON space_nodes(parent_id,sort_order,id);",
        );
      if (!hasTable(db, 'space_tree_meta'))
        db.exec(
          "CREATE TABLE space_tree_meta (key TEXT PRIMARY KEY, value INTEGER NOT NULL); INSERT INTO space_tree_meta(key,value) VALUES('tree_revision',0);",
        );
      db.prepare(
        "INSERT OR IGNORE INTO space_tree_meta(key,value) VALUES('tree_revision',0)",
      ).run();
      if (!db.prepare('SELECT 1 FROM space_nodes LIMIT 1').get()) {
        const docs = db
          .prepare(
            "SELECT id,created_at,updated_at FROM review_documents ORDER BY COALESCE(NULLIF(updated_at,''),NULLIF(created_at,'')) DESC,rowid DESC",
          )
          .all();
        const put = db.prepare("INSERT INTO space_nodes VALUES(?,'document',NULL,?,NULL,?,?,?)");
        docs.forEach((row, index) =>
          put.run(
            `document:${requiredString(row.id)}`,
            index,
            requiredString(row.id),
            typeof row.created_at === 'string' ? row.created_at : new Date(0).toISOString(),
            typeof row.updated_at === 'string'
              ? row.updated_at
              : typeof row.created_at === 'string'
                ? row.created_at
                : new Date(0).toISOString(),
          ),
        );
      }
      db.exec('COMMIT');
      return;
    }
    const backupSuffix =
      lockedVersion === 'markdown-text-v1' || lockedVersion === 'markdown-text-v2'
        ? 'pre-v3'
        : lockedVersion === 'markdown-text-v3'
          ? 'pre-v4'
          : lockedVersion === REVIEW_SCHEMA && Number(lockedLayout) === 4
            ? 'pre-v5'
            : null;
    if (backupSuffix) {
      diagnostics('database.backup.start');
      try {
        makePreMigrationBackup(db, databasePath, backupSuffix);
        diagnostics('database.backup.complete', { outcome: 'success' });
      } catch (error) {
        diagnostics('database.backup.failure', {
          level: 'error',
          outcome: 'failure',
          errorCode: safeErrorCode(error),
          faultDomain: safeFaultDomain(error),
        });
        throw error;
      }
    }
    const expectedColumns = {
      review_documents: ['id', 'version', 'content', 'created_at', 'updated_at', 'ui_revision'],
      review_suggestions: [
        'id',
        'doc_id',
        'status',
        'base_version',
        'from_pos',
        'to_pos',
        'expected',
        'replacement',
        'before_context',
        'after_context',
        'created_order',
        'author',
        'created_at',
        'explanation',
      ],
      review_operations: ['id', 'fingerprint', 'result'],
      review_changes: [
        'doc_id',
        'version',
        'from_pos',
        'to_pos',
        'inserted_length',
        'suggestion_order',
      ],
      space_comments: [
        'id',
        'doc_id',
        'quote',
        'body',
        'from_pos',
        'to_pos',
        'doc_version',
        'status',
        'request_id',
        'context_before',
        'context_after',
        'created_at',
      ],
      space_comment_sends: [
        'id',
        'fingerprint',
        'session_id',
        'doc_id',
        'payload',
        'status',
        'error',
      ],
      space_comment_completions: ['id', 'fingerprint', 'doc_id', 'result', 'created_at'],
      space_comment_results: [
        'comment_id',
        'doc_id',
        'suggestion_ids',
        'operation_id',
        'updated_at',
        'status',
        'reason',
      ],
      collaboration_instructions: ['scope', 'content', 'version', 'updated_at'],
      collaboration_operations: ['id', 'fingerprint', 'result'],
      space_nodes: [
        'id',
        'kind',
        'parent_id',
        'sort_order',
        'folder_name',
        'document_id',
        'created_at',
        'updated_at',
      ],
      space_tree_meta: ['key', 'value'],
    };
    for (const [table, expected] of Object.entries(expectedColumns))
      if (hasTable(db, table)) {
        const actual = db
          .prepare(`PRAGMA table_info(\"${table}\")`)
          .all()
          .map((column) => String(column.name));
        if (actual.some((column) => !expected.includes(column)))
          fail('DATA_LAYOUT_MISMATCH', `Unknown columns in ${table}; original data was preserved`, {
            table,
          });
      }
    const snapshot = snapshotTables(db);
    if (version === 'markdown-text-v1' || version === 'markdown-text-v2') {
      verifySource(db, version, snapshot);
      migrateLegacyProcessing(snapshot);
    }
    for (const name of [
      ...tables,
      'space_meta',
      'cospace_data_layout',
      'cospace_migrations',
      'space_comment_processing',
    ]) {
      if (hasTable(db, name)) db.exec(`DROP TABLE "${name}"`);
    }
    installReviewSchema(db);
    restoreRows(db, snapshot);
    if (!snapshot.space_nodes?.length && snapshot.review_documents.length) {
      const put = db.prepare(
        "INSERT INTO space_nodes(id,kind,parent_id,sort_order,folder_name,document_id,created_at,updated_at) VALUES(?,'document',NULL,?,NULL,?,?,?)",
      );
      snapshot.review_documents.forEach((row, index) =>
        put.run(
          `document:${requiredString(row.id)}`,
          index,
          requiredString(row.id),
          typeof row.created_at === 'string' ? row.created_at : new Date(0).toISOString(),
          typeof row.updated_at === 'string'
            ? row.updated_at
            : typeof row.created_at === 'string'
              ? row.created_at
              : new Date(0).toISOString(),
        ),
      );
    }
    db.prepare("INSERT INTO space_tree_meta(key,value) VALUES('tree_revision',0)");
    createRevisionTriggers(db);
    db.exec(
      "CREATE INDEX IF NOT EXISTS review_operations_document_idx ON review_operations(CASE WHEN json_valid(result) THEN CASE WHEN json_type(result,'$.content')='text' THEN json_extract(result,'$.id') END END)",
    );
    db.prepare("INSERT INTO space_meta(key,value) VALUES('schema',?)").run(REVIEW_SCHEMA);
    db.prepare('INSERT INTO cospace_data_layout(id,version) VALUES(1,?)').run(DATA_LAYOUT);
    db.prepare('INSERT OR IGNORE INTO cospace_migrations(id) VALUES(?)').run(MIGRATION_ID);
    db.exec('PRAGMA foreign_key_check');
    const fk = db.prepare('PRAGMA foreign_key_check').all();
    if (fk.length)
      fail('DATA_MIGRATION_INVALID', 'Foreign key validation failed after migration', {
        violations: fk.slice(0, 20),
      });
    const integrity = db.prepare('PRAGMA integrity_check').get()?.integrity_check;
    if (integrity !== 'ok')
      fail('DATA_MIGRATION_INVALID', 'SQLite integrity validation failed after migration', {
        result: integrity ?? null,
      });
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {}
    throw error;
  }
}

export function migrateDatabase(
  db: DatabaseSync,
  home: string | null,
  {
    journalMode = false,
    databasePath = null,
    diagnostics: emit = () => {},
  }: {
    journalMode?: boolean;
    databasePath?: string | null;
    diagnostics?: MigrationDiagnosticSink;
  } = {},
): void {
  const diagnostics = (event: string, fields?: Record<string, unknown>) => {
    try {
      emit(event, fields);
    } catch {}
  };
  const started = performance.now();
  diagnostics('database.migration.start');
  try {
    db.exec('PRAGMA foreign_keys=OFF; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL');
    if (journalMode) db.exec('PRAGMA journal_mode=WAL');
    migrateReviewSchema(db, databasePath, diagnostics);
    migrateLegacyCollaboration(home, db);
    db.exec('PRAGMA foreign_keys=ON');
    diagnostics('database.migration.complete', {
      outcome: 'success',
      durationMs: Math.round(performance.now() - started),
    });
  } catch (error) {
    diagnostics('database.migration.failure', {
      level: 'error',
      outcome: 'failure',
      errorCode: safeErrorCode(error),
      faultDomain: safeFaultDomain(error),
      durationMs: Math.round(performance.now() - started),
    });
    throw error;
  }
}
