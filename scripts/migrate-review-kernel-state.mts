#!/usr/bin/env node
/** Offline, explicit migration from normalized SQLite rows to the ReviewKernel aggregate state. */
import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import { acquireProfileOwnership } from '../packages/profile/index.ts';
import { SpaceService } from '../packages/storage-sqlite/src/space-service.ts';
import { CollaborationStore } from '../packages/storage-sqlite/src/collaboration-store.ts';
import {
  SqliteReviewStorage,
  initializeReviewKernelState,
  type KernelState,
  type LegacyOperation,
} from '../packages/storage-sqlite/src/review-storage.ts';
import type { ReviewComment, Suggestion } from '../packages/review-core/src/model.ts';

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

export function migrateReviewKernelState(home: string) {
  if (typeof home !== 'string' || !path.isAbsolute(home))
    fail('INVALID_INPUT', 'Provide an absolute profile path');
  const profile = path.resolve(home),
    databasePath = path.join(profile, 'review.sqlite');
  if (!existsSync(databasePath))
    fail('DATA_LAYOUT_MISMATCH', 'No review database exists at the selected profile');
  const release = acquireProfileOwnership(profile);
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
    release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2),
    index = args.indexOf('--home');
  const home = index >= 0 ? args[index + 1] : undefined;
  if (!home || !path.isAbsolute(home)) {
    console.error(
      'Usage: node scripts/migrate-review-kernel-state.mts --home <absolute-profile-path>',
    );
    process.exitCode = 2;
  } else {
    try {
      console.log(JSON.stringify(migrateReviewKernelState(home)));
    } catch (error: unknown) {
      const code =
        error !== null &&
        typeof error === 'object' &&
        'code' in error &&
        typeof error.code === 'string'
          ? error.code
          : 'INTERNAL_ERROR';
      console.error(`Kernel state migration failed (${code}). Source data was retained.`);
      process.exitCode = 1;
    }
  }
}
