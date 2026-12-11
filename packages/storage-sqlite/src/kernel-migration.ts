/**
 * One-time conversion from the normalized review tables to the ReviewKernel
 * aggregate state.
 *
 * The CLI (`scripts/migrate-review-kernel-state.mts`) and the DSH plugin's
 * in-app repair share this module so a user never depends on knowing a script
 * exists. The migration always copies the database first, validates the copy,
 * and leaves every source row in place: it adds `review_kernel_state`, it never
 * rewrites or drops legacy data. Re-running it is a no-op once the state row
 * exists, so an interrupted or repeated attempt cannot corrupt a profile.
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SpaceService } from './space-service.ts';
import { CollaborationStore } from './collaboration-store.ts';
import {
  SqliteReviewStorage,
  initializeReviewKernelState,
  type KernelState,
  type LegacyOperation,
} from './review-storage.ts';
import type { ReviewComment, Suggestion } from '@cospace/review-core';

/** Outcome of a migration attempt; `backup` is the retained pre-migration copy. */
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

const quotePath = (value: string): string => `'${value.replaceAll("'", "''")}'`;
const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code });
};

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
      'review_documents',
      'review_suggestions',
      'review_operations',
      'space_comments',
      'space_comment_sends',
      'collaboration_instructions',
    ]) {
      const sourceCount = new DatabaseSync(databasePath, { readOnly: true });
      try {
        const exists = sourceCount
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
          .get(table);
        if (!exists) continue;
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

function legacyOperations(db: DatabaseSync): LegacyOperation[] {
  const rows: LegacyOperation[] = [];
  for (const table of ['review_operations', 'collaboration_operations']) {
    for (const row of db.prepare(`SELECT id,fingerprint,result FROM "${table}"`).all()) {
      if (
        typeof row.id !== 'string' ||
        typeof row.fingerprint !== 'string' ||
        typeof row.result !== 'string'
      )
        return fail('DATA_MIGRATION_INVALID', 'Invalid legacy operation record');
      rows.push({ id: row.id, fingerprint: row.fingerprint, result: row.result });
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

function captureState(space: SpaceService, collaboration: CollaborationStore) {
  const tree = space.getTreeSnapshot();
  const sendRows = new Map<
    string,
    {
      operationId: string;
      sessionId: string | null;
      docId: string;
      status: 'sending' | 'sent' | 'failed' | 'unknown';
      commentIds: string[];
      comments: Array<Record<string, unknown>>;
    }
  >();
  const sendRecords = space.repository.store.db
    .prepare('SELECT id,session_id,doc_id,status,payload FROM space_comment_sends')
    .all() as Array<{
    id: string;
    session_id: string;
    doc_id: string;
    status: string;
    payload: string;
  }>;
  for (const row of sendRecords) {
    const comments = JSON.parse(row.payload) as Array<Record<string, unknown>>;
    if (!['sending', 'sent', 'failed', 'unknown'].includes(row.status))
      fail('DATA_MIGRATION_INVALID', 'Unknown comment send state in source data');
    sendRows.set(row.id, {
      operationId: row.id,
      sessionId: row.session_id,
      docId: row.doc_id,
      status: row.status as 'sending' | 'sent' | 'failed' | 'unknown',
      commentIds: comments.map((comment) => String(comment.id)),
      comments,
    });
  }
  const documents = tree.documents.map((summary) => {
    const document = space.readDocument(summary.id);
    const comments: ReviewComment[] = space.listComments(summary.id).map((comment) => ({
      ...comment,
      requestId: comment.requestId ?? undefined,
      processing: comment.processing
        ? {
            ...comment.processing,
            suggestionIds: comment.processing.suggestionIds?.map(String),
            suggestions: comment.processing.suggestions
              ?.filter((item): item is NonNullable<typeof item> => Boolean(item))
              .map((item) => ({
                id: String(item.id),
                status: item.status as Suggestion['status'],
              })),
          }
        : undefined,
      ...(comment.requestId && sendRows.has(comment.requestId)
        ? { send: sendRows.get(comment.requestId) }
        : {}),
    }));
    return {
      ...document,
      revision: document.revision ?? document.version,
      suggestions: space.listSuggestions(summary.id, 'all').suggestions,
      comments,
    };
  });
  const instructionRows = collaboration.db
    .prepare('SELECT scope,content,version,updated_at FROM collaboration_instructions')
    .all() as Array<{ scope: string; content: string; version: number; updated_at: string }>;
  const instructions = Object.fromEntries(
    instructionRows.map((row) => [
      row.scope === 'global' ? 'global' : row.scope,
      {
        scope: row.scope === 'global' ? 'global' : 'document',
        ...(row.scope.startsWith('doc:') ? { docId: row.scope.slice(4) } : {}),
        content: row.content,
        version: row.version,
        updatedAt: row.updated_at,
      },
    ]),
  );
  if (new Set(documents.map((document) => document.id)).size !== documents.length)
    fail('DATA_MIGRATION_INVALID', 'Duplicate document IDs in source state');
  if (
    documents.some(
      (document) => !Array.isArray(document.suggestions) || !Array.isArray(document.comments),
    )
  )
    fail('DATA_MIGRATION_INVALID', 'Incomplete review document in source state');
  const documentIds = new Set(documents.map((document) => document.id));
  if (tree.nodes.some((node) => node.kind === 'document' && !documentIds.has(node.documentId)))
    fail('DATA_MIGRATION_INVALID', 'Tree contains a document without review data');
  return {
    documents,
    nodes: tree.nodes,
    treeRevision: tree.treeRevision,
    instructions,
    storageVersion: 1 as const,
  } satisfies KernelState;
}

/**
 * Convert one profile's legacy rows into kernel state, retaining a backup.
 *
 * The caller owns the profile lock: acquire it first so a live service cannot
 * race the conversion, and release it after this returns.
 * @param {string} home - absolute profile directory holding `review.sqlite`.
 * @returns {{status:'migrated'|'already-migrated',documents:number,folders?:number,backup:string|null}} Migration outcome.
 */
export function migrateReviewKernelState(home: string): KernelMigrationResult {
  if (typeof home !== 'string' || !path.isAbsolute(home))
    fail('INVALID_INPUT', 'Provide an absolute profile path');
  const profile = path.resolve(home),
    databasePath = path.join(profile, 'review.sqlite');
  if (!existsSync(databasePath))
    fail('DATA_LAYOUT_MISMATCH', 'No review database exists at the selected profile');
  let space: SpaceService | undefined, collaboration: CollaborationStore | undefined;
  try {
    const before = new DatabaseSync(databasePath, { readOnly: true });
    try {
      if (
        before
          .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='review_kernel_state'")
          .get() &&
        before.prepare('SELECT 1 FROM review_kernel_state WHERE id=1').get()
      ) {
        before.close();
        const current = new SqliteReviewStorage(databasePath);
        try {
          const state = current.readTree();
          return { status: 'already-migrated', documents: state.documents.length, backup: null };
        } finally {
          current.close();
        }
      }
    } finally {
      try {
        before.close();
      } catch {}
    }
    const backup = backupDatabase(databasePath);
    space = new SpaceService(profile);
    collaboration = new CollaborationStore(profile);
    const state = captureState(space, collaboration);
    const operations = legacyOperations(space.repository.store.db);
    initializeReviewKernelState(databasePath, state, operations);
    const check = new SqliteReviewStorage(databasePath);
    try {
      const persisted = check.readTree();
      if (
        persisted.documents.length !== state.documents.length ||
        persisted.nodes.length !== state.nodes.length ||
        persisted.treeRevision !== state.treeRevision
      )
        fail(
          'DATA_MIGRATION_INVALID',
          'Migrated state validation does not match the source snapshot',
        );
    } finally {
      check.close();
    }
    return {
      status: 'migrated',
      documents: state.documents.length,
      folders: state.nodes.filter((node) => node.kind === 'folder').length,
      backup,
    };
  } finally {
    collaboration?.close();
    space?.close();
  }
}
