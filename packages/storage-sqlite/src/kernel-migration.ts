/**
 * One-time conversion from historic review layouts to per-record storage.
 *
 * The conversion runs on open (`review-storage.ts`) so a profile written by an
 * older release never becomes a dead end, and the offline CLI wraps the same
 * function. It reads the legacy rows directly instead of importing the legacy
 * services: those belong to the previous runtime, and keeping them out of the
 * plugin keeps the shipped bundle on the current storage path.
 *
 * Safety contract, unchanged from the offline script it replaces:
 * - the database is copied, verified and retained before anything is written;
 * - the current storage tables are installed atomically and source rows are retained;
 * - a profile that already uses the current layout is left alone;
 * - invalid legacy rows abort before the write, never during it.
 */
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  canEditDocument,
  documentTitle,
  normalizeSuggestionMetadata,
  resolveCommentAnchor,
} from '@cospace/review-core';
import type {
  CommentProcessingStatus,
  CommentStatus,
  ReviewComment,
  ReviewDocument,
  ReviewTreeNode,
  Suggestion,
  SuggestionStatus,
} from '@cospace/review-core';
import {
  initializeReviewKernelState,
  legacyTables,
  type KernelState,
  type LegacyOperation,
} from './kernel-state.ts';
import { readDataState } from './data-state.ts';
import { DATA_LAYOUT_VERSION } from './data-layout.ts';
import { isKernelState, readPayload } from './kernel-records.ts';
import { migrateDatabase, REVIEW_SCHEMA } from './migrations/index.ts';

/** Outcome of a migration attempt; `backup` is the retained pre-conversion copy. */
export interface KernelMigrationResult {
  /** `migrated` when state was written, `already-migrated` when it already existed. */
  status: 'migrated' | 'already-migrated';
  /** Documents carried into the aggregate state. */
  documents: number;
  /** Folders carried into the aggregate tree. */
  folders?: number;
  /** Absolute path of the retained backup, or null when nothing was written. */
  backup: string | null;
}

type Row = Record<string, unknown>;

const CONTEXT = 32;
const COMMENT_STATUSES = new Set(['pending', 'sending', 'sent', 'failed', 'unknown', 'processed']);
const SUGGESTION_STATUSES = new Set(['pending', 'accepted', 'rejected', 'conflicted']);

const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code, faultDomain: 'core' });
};

const text = (value: unknown): string => {
  if (typeof value !== 'string') return fail('DATA_MIGRATION_INVALID', 'Expected a text column');
  return value;
};
const optionalText = (value: unknown): string | null =>
  value === null || value === undefined ? null : text(value);
const integer = (value: unknown): number => {
  if (typeof value !== 'number' || !Number.isSafeInteger(value))
    return fail('DATA_MIGRATION_INVALID', 'Expected an integer column');
  return value;
};
const hasTable = (db: DatabaseSync, name: string): boolean =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
const groupBy = <T>(rows: T[], key: (row: T) => string): Map<string, T[]> => {
  const grouped = new Map<string, T[]>();
  for (const row of rows) {
    const id = key(row);
    const list = grouped.get(id);
    if (list) list.push(row);
    else grouped.set(id, [row]);
  }
  return grouped;
};
const quotePath = (value: string): string => `'${value.replaceAll("'", "''")}'`;

function contextFor(content: string, from: number, to: number) {
  return { before: content.slice(0, from).slice(-CONTEXT), after: content.slice(to, to + CONTEXT) };
}

function backupDatabase(databasePath: string): string {
  const destination = `${databasePath}.pre-kernel-${new Date().toISOString().replaceAll(':', '-')}-${randomUUID().slice(0, 8)}.bak`;
  const source = new DatabaseSync(databasePath);
  try {
    source.exec(`VACUUM INTO ${quotePath(destination)}`);
  } finally {
    source.close();
  }
  const check = new DatabaseSync(destination, { readOnly: true });
  try {
    if (check.prepare('PRAGMA integrity_check').get()?.integrity_check !== 'ok')
      fail('DATA_MIGRATION_INVALID', 'SQLite backup integrity validation failed');
    for (const table of [
      ...legacyTables,
      'space_tree_meta',
      'review_kernel_state',
      'review_kernel_operations',
    ]) {
      if (!hasTable(check, table)) continue;
      const sourceCount = new DatabaseSync(databasePath, { readOnly: true });
      try {
        if (!hasTable(sourceCount, table)) continue;
        const original = sourceCount.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get()?.n;
        const copied = check.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get()?.n;
        if (original !== copied)
          fail('DATA_MIGRATION_INVALID', 'SQLite backup row counts do not match the source');
      } finally {
        sourceCount.close();
      }
    }
  } finally {
    check.close();
  }
  return destination;
}

function readOperations(db: DatabaseSync): LegacyOperation[] {
  const rows: LegacyOperation[] = [];
  for (const table of ['review_operations', 'collaboration_operations']) {
    if (!hasTable(db, table)) continue;
    for (const row of db.prepare(`SELECT id,fingerprint,result FROM "${table}"`).all() as Row[]) {
      rows.push({
        id: text(row.id),
        fingerprint: text(row.fingerprint),
        result: text(row.result),
      });
    }
  }
  const unique = new Map<string, LegacyOperation>();
  for (const row of rows) {
    const previous = unique.get(row.id);
    if (previous && (previous.fingerprint !== row.fingerprint || previous.result !== row.result))
      fail('DATA_MIGRATION_INVALID', 'Conflicting legacy operation records share an ID');
    unique.set(row.id, row);
  }
  return [...unique.values()];
}

function readInstructions(db: DatabaseSync): Record<string, unknown> {
  if (!hasTable(db, 'collaboration_instructions')) return {};
  const rows = db
    .prepare('SELECT scope,content,version,updated_at FROM collaboration_instructions')
    .all() as Row[];
  return Object.fromEntries(
    rows.map((row) => {
      const scope = text(row.scope);
      return [
        scope === 'global' ? 'global' : scope,
        {
          scope: scope === 'global' ? 'global' : 'document',
          ...(scope.startsWith('doc:') ? { docId: scope.slice(4) } : {}),
          content: text(row.content),
          version: integer(row.version),
          updatedAt: text(row.updated_at),
        },
      ];
    }),
  );
}

function readTree(db: DatabaseSync) {
  if (!hasTable(db, 'space_nodes')) return { nodes: [] as ReviewTreeNode[], treeRevision: 0 };
  const nodes = (
    db
      .prepare(
        'SELECT id,kind,parent_id,sort_order,folder_name,document_id,created_at,updated_at FROM space_nodes ORDER BY parent_id,sort_order,id',
      )
      .all() as Row[]
  ).map((row) => {
    const raw = text(row.kind);
    if (raw !== 'folder' && raw !== 'document')
      return fail('DATA_MIGRATION_INVALID', 'Unknown tree node kind');
    // Legacy rows carry both nullable columns on every node; the persisted
    // shape keeps them so the converted state matches what the offline script
    // produced, and the read-side validator ignores the spare key.
    return {
      id: text(row.id),
      kind: raw,
      parentId: optionalText(row.parent_id),
      sortOrder: integer(row.sort_order),
      name: optionalText(row.folder_name),
      documentId: optionalText(row.document_id),
      createdAt: text(row.created_at),
      updatedAt: text(row.updated_at),
    } as ReviewTreeNode;
  });
  const revisionRow = hasTable(db, 'space_tree_meta')
    ? (db.prepare("SELECT value FROM space_tree_meta WHERE key='tree_revision'").get() as
        Row | undefined)
    : undefined;
  const treeRevision = revisionRow ? integer(revisionRow.value) : 0;
  return { nodes, treeRevision };
}

function readDocuments(db: DatabaseSync): ReviewDocument[] {
  if (!hasTable(db, 'review_documents')) return [];
  const documents = db
    .prepare(
      "SELECT id,content,version,ui_revision,created_at,updated_at FROM review_documents ORDER BY COALESCE(NULLIF(updated_at,''), NULLIF(created_at,'')) DESC, rowid DESC",
    )
    .all() as Row[];
  const suggestionRows = hasTable(db, 'review_suggestions')
    ? (db
        .prepare(
          'SELECT id,doc_id,status,base_version,from_pos,to_pos,expected,replacement,author,explanation,created_at,created_order FROM review_suggestions ORDER BY created_order',
        )
        .all() as Row[])
    : [];
  const commentRows = hasTable(db, 'space_comments')
    ? (db.prepare('SELECT * FROM space_comments ORDER BY rowid').all() as Row[])
    : [];
  const resultRows = hasTable(db, 'space_comment_results')
    ? (db.prepare('SELECT * FROM space_comment_results').all() as Row[])
    : [];
  const sendRows = hasTable(db, 'space_comment_sends')
    ? (db
        .prepare('SELECT id,session_id,doc_id,status,payload FROM space_comment_sends')
        .all() as Row[])
    : [];
  const sends = new Map(
    sendRows.map((row) => {
      const status = text(row.status);
      if (!['sending', 'sent', 'failed', 'unknown'].includes(status))
        fail('DATA_MIGRATION_INVALID', 'Unknown comment send state in source data');
      const comments = JSON.parse(text(row.payload)) as Array<Record<string, unknown>>;
      if (!Array.isArray(comments)) fail('DATA_MIGRATION_INVALID', 'Invalid comment send payload');
      return [
        text(row.id),
        {
          operationId: text(row.id),
          sessionId: text(row.session_id),
          docId: text(row.doc_id),
          status: status as CommentStatus,
          commentIds: comments.map((comment) => String(comment.id)),
          comments,
        },
      ];
    }),
  );
  const results = new Map(
    resultRows.map((row) => {
      const raw = text(row.suggestion_ids);
      let decoded: unknown;
      try {
        decoded = JSON.parse(raw);
      } catch {
        return fail('DATA_MIGRATION_INVALID', 'Invalid comment suggestion IDs');
      }
      if (
        !Array.isArray(decoded) ||
        decoded.some((value) => !Number.isSafeInteger(value) || (value as number) <= 0)
      )
        return fail('DATA_MIGRATION_INVALID', 'Invalid comment suggestion IDs');
      return [
        text(row.comment_id),
        {
          commentId: text(row.comment_id),
          docId: text(row.doc_id),
          suggestionIds: (decoded as number[]).map((value) => String(value)),
          operationId: text(row.operation_id),
          updatedAt: text(row.updated_at),
          status: text(row.status),
          reason: optionalText(row.reason),
        },
      ];
    }),
  );
  const suggestionsByDocument = groupBy(suggestionRows, (row) => text(row.doc_id));
  const commentsByDocument = groupBy(commentRows, (row) => text(row.doc_id));
  const statusById = new Map(
    suggestionRows.map((row) => [String(row.id), text(row.status)] as const),
  );

  return documents.map((row): ReviewDocument => {
    const id = text(row.id);
    const content = text(row.content);
    const rows = suggestionsByDocument.get(id) ?? [];
    const suggestions = rows.map((item): Suggestion => {
      const status = text(item.status);
      if (!SUGGESTION_STATUSES.has(status))
        return fail('DATA_MIGRATION_INVALID', 'Unknown suggestion status in source data');
      return {
        id: String(item.id),
        status: status as SuggestionStatus,
        baseVersion: integer(item.base_version),
        from: integer(item.from_pos),
        to: integer(item.to_pos),
        expected: text(item.expected),
        replacement: text(item.replacement),
        ...normalizeSuggestionMetadata({ author: item.author, explanation: item.explanation }),
        createdAt:
          item.created_at === null || item.created_at === '' ? null : text(item.created_at),
        order: integer(item.created_order),
      };
    });
    const comments = (commentsByDocument.get(id) ?? []).map((item): ReviewComment => {
      const status = text(item.status);
      if (!COMMENT_STATUSES.has(status))
        return fail('DATA_MIGRATION_INVALID', 'Unknown comment status in source data');
      const quote = text(item.quote);
      const from = integer(item.from_pos);
      const to = integer(item.to_pos);
      const anchorVersion = integer(item.doc_version);
      let contextBefore = optionalText(item.context_before) ?? '';
      let contextAfter = optionalText(item.context_after) ?? '';
      // Older comments predate the context columns; recover the window from the
      // stored coordinates only when they still match the accepted text.
      if (!contextBefore && !contextAfter && from >= 0 && to <= content.length) {
        if (content.slice(from, to) === quote) {
          const window = contextFor(content, from, to);
          contextBefore = window.before;
          contextAfter = window.after;
        }
      }
      const resolved = resolveCommentAnchor(
        content,
        { quote, anchor: { from, to, version: anchorVersion }, contextBefore, contextAfter },
        integer(row.version),
      );
      const requestId = optionalText(item.request_id);
      const state = results.get(text(item.id));
      const processing = {
        status: (state?.status ??
          (status === 'processed' ? 'processed' : 'pending')) as CommentProcessingStatus,
        suggestionIds: state?.suggestionIds ?? [],
        suggestions: (state?.suggestionIds ?? [])
          .filter((suggestionId) =>
            (suggestionsByDocument.get(id) ?? []).some((s) => String(s.id) === suggestionId),
          )
          .map((suggestionId) => ({
            id: suggestionId,
            status: (statusById.get(suggestionId) ?? 'pending') as SuggestionStatus,
          })),
        reason: state?.reason ?? null,
        operationId: state?.operationId ?? null,
        updatedAt: state?.updatedAt ?? null,
      };
      return {
        id: text(item.id),
        docId: id,
        quote,
        body: text(item.body),
        anchor: { from, to, version: anchorVersion },
        resolved,
        status: status as CommentStatus,
        stale: resolved === null,
        requestId: requestId ?? undefined,
        createdAt: optionalText(item.created_at),
        processing,
        ...(requestId && sends.has(requestId) ? { send: sends.get(requestId) } : {}),
        // The legacy reader also exposed the re-anchored range and staleness;
        // they are part of the persisted state the old converter produced.
      } as ReviewComment;
    });
    const blocking = {
      id,
      title: '',
      content,
      version: integer(row.version),
      suggestions,
      comments: (commentsByDocument.get(id) ?? []).map((item) => ({
        id: String(item.id),
        status: text(item.status) as CommentStatus,
      })),
    };
    return {
      id,
      title: documentTitle(content, id),
      version: integer(row.version),
      revision: integer(row.ui_revision),
      content,
      createdAt: optionalText(row.created_at),
      updatedAt: optionalText(row.updated_at),
      suggestions,
      comments,
      editable: canEditDocument(blocking),
    } as ReviewDocument;
  });
}

/** Read the normalized rows into the aggregate state, or fail without writing. */
export function captureLegacyState(db: DatabaseSync): KernelState {
  const documents = readDocuments(db);
  const { nodes, treeRevision } = readTree(db);
  const instructions = readInstructions(db);
  if (new Set(documents.map((document) => document.id)).size !== documents.length)
    return fail('DATA_MIGRATION_INVALID', 'Duplicate document IDs in source state');
  const documentIds = new Set(documents.map((document) => document.id));
  if (nodes.some((node) => node.kind === 'document' && !documentIds.has(node.documentId ?? '')))
    return fail('DATA_MIGRATION_INVALID', 'Tree contains a document without review data');
  return { documents, nodes, treeRevision, instructions, storageVersion: 1 };
}

/**
 * Convert the profile at `databasePath`, retaining a verified backup.
 *
 * The caller owns the profile lock: acquire it before calling so a live service
 * cannot race the conversion, and release it afterwards.
 */
export function upgradeLegacyDatabase(databasePath: string): KernelMigrationResult {
  if (!existsSync(databasePath))
    fail('DATA_LAYOUT_MISMATCH', 'No review database exists at the selected profile');
  const current = readDataState(databasePath);
  if (current.representation === 'kernel')
    return { status: 'already-migrated', documents: current.documents, backup: null };
  const backup = backupDatabase(databasePath);
  const source = new DatabaseSync(backup, { readOnly: true, timeout: 5000 });
  let state: KernelState;
  let operations: LegacyOperation[] = [];
  try {
    const schema = hasTable(source, 'space_meta')
      ? source.prepare("SELECT value FROM space_meta WHERE key='schema'").get()?.value
      : null;
    if (current.representation === 'aggregate') {
      // Its operation ledger is already in the current format. Keeping it
      // in place preserves both historical fingerprints and expiry records.
      const row = source.prepare('SELECT payload FROM review_kernel_state WHERE id=1').get();
      state = readPayload(row?.payload, isKernelState);
    } else if (schema === REVIEW_SCHEMA && current.layout === DATA_LAYOUT_VERSION) {
      state = captureLegacyState(source);
      operations = readOperations(source);
    } else {
      // Normalize a disposable copy so failed validation leaves both the
      // user's original tables and the verified backup in their original format.
      const staging = mkdtempSync(path.join(tmpdir(), 'cospace-kernel-migration-'));
      try {
        const stagedPath = path.join(staging, 'review.sqlite');
        copyFileSync(backup, stagedPath);
        const staged = new DatabaseSync(stagedPath, { timeout: 5000 });
        try {
          migrateDatabase(staged, null);
          state = captureLegacyState(staged);
          operations = readOperations(staged);
        } finally {
          staged.close();
        }
      } finally {
        rmSync(staging, { recursive: true, force: true });
      }
    }
  } finally {
    source.close();
  }
  initializeReviewKernelState(databasePath, state, operations);
  return {
    status: 'migrated',
    documents: state.documents.length,
    folders: state.nodes.filter((node) => node.kind === 'folder').length,
    backup,
  };
}

/** Convert the profile in `home`, refusing a path that holds no review database. */
export function migrateReviewKernelState(home: string): KernelMigrationResult {
  if (typeof home !== 'string' || !path.isAbsolute(home))
    fail('INVALID_INPUT', 'Provide an absolute profile path');
  return upgradeLegacyDatabase(path.join(path.resolve(home), 'review.sqlite'));
}
