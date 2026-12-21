import { DatabaseSync, type SQLOutputValue } from 'node:sqlite';
import path from 'node:path';
import { migrateDatabase } from '../../../packages/storage-sqlite/src/migrations/index.ts';
import { createHash } from 'node:crypto';
import { createId } from '@cospace/id';
import { ReviewError } from './review-core.ts';
import { createComment, resolveCommentAnchor, deleteComment } from '@cospace/review-core';
import type { CommentInput, CommentStatus, ReviewDocument } from '@cospace/review-core';
interface CommentRow {
  id: string;
  doc_id: string;
  quote: string;
  body: string;
  from_pos: number;
  to_pos: number;
  doc_version: number;
  status: CommentStatus;
  request_id: string | null;
  context_before: string | null;
  context_after: string | null;
  created_at: string | null;
}
interface ResultRow {
  comment_id: string;
  suggestion_ids: string;
  status: 'pending' | 'processed' | 'needs_clarification';
  reason: string | null;
  operation_id: string | null;
  updated_at: string | null;
}
interface LinkSuggestionsInput {
  docId: string;
  commentId: string;
  suggestionIds: number[];
  operationId: string;
}
interface CompletionInput {
  docId: string;
  operationId: string;
  results: { commentId: string; suggestionIds: number[] }[];
}
interface LinkSuggestionInput {
  docId: string;
  commentId: string;
  suggestionId: number;
  operationId: string;
}
interface SendInput {
  docId: string;
  commentIds: string[];
  sessionId: string;
  operationId: string;
}
interface FinishSendInput {
  operationId: string;
  status: 'sent' | 'failed' | 'unknown';
  error?: string | null;
}
const fail = (code: string, message: string, details: Record<string, unknown> = {}): never => {
  throw new ReviewError(code, message, details);
};
const nonempty = (x: unknown): x is string =>
  typeof x === 'string' && x.trim().length > 0 && x.length <= 4000;
const digest = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const parse = (value: string): unknown => JSON.parse(value);
const isPositiveIntegerArray = (value: unknown): value is number[] =>
  Array.isArray(value) &&
  value.every(
    (item: unknown) => typeof item === 'number' && Number.isSafeInteger(item) && item > 0,
  );
const parseSuggestionIds = (value: string): number[] => {
  const parsed = parse(value);
  if (!isPositiveIntegerArray(parsed))
    return fail('DATA_MIGRATION_INVALID', 'Invalid comment suggestion IDs');
  return parsed;
};
const parseObject = (value: string): Record<string, unknown> => {
  const parsed = parse(value);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))
    return fail('DATA_MIGRATION_INVALID', 'Invalid persisted comment result');
  return parsed as Record<string, unknown>;
};
const parseCommentPayload = (value: string): Record<string, unknown>[] => {
  const parsed = parse(value);
  if (
    !Array.isArray(parsed) ||
    parsed.some((item) => item === null || typeof item !== 'object' || Array.isArray(item))
  )
    return fail('DATA_MIGRATION_INVALID', 'Invalid persisted comment payload');
  return parsed as Record<string, unknown>[];
};
function parseCompletionResult(value: string): {
  docId: string;
  operationId: string;
  results: { commentId: string; suggestionIds: number[] }[];
} {
  const object = parseObject(value);
  if (typeof object.docId !== 'string' || typeof object.operationId !== 'string')
    return fail('DATA_MIGRATION_INVALID', 'Invalid persisted completion result');
  const results = object.results;
  if (
    !Array.isArray(results) ||
    results.some(
      (item) =>
        item === null ||
        typeof item !== 'object' ||
        Array.isArray(item) ||
        typeof item.commentId !== 'string' ||
        !isPositiveIntegerArray(item.suggestionIds),
    )
  )
    return fail('DATA_MIGRATION_INVALID', 'Invalid persisted completion result');
  return { docId: object.docId, operationId: object.operationId, results };
}
const CONTEXT = 32;
const requiredText = (row: Record<string, SQLOutputValue>, field: string): string => {
  const value = row[field];
  if (typeof value !== 'string')
    return fail('DATA_MIGRATION_INVALID', `Invalid ${field} in comment data`);
  return value;
};
const requiredNumber = (row: Record<string, SQLOutputValue>, field: string): number => {
  const value = row[field];
  if (typeof value !== 'number' || !Number.isSafeInteger(value))
    return fail('DATA_MIGRATION_INVALID', `Invalid ${field} in comment data`);
  return value;
};
const nullableText = (row: Record<string, SQLOutputValue>, field: string): string | null => {
  const value = row[field];
  if (value === null) return null;
  if (typeof value !== 'string')
    return fail('DATA_MIGRATION_INVALID', `Invalid ${field} in comment data`);
  return value;
};
const commentStatuses = new Set<CommentStatus>([
  'pending',
  'sending',
  'sent',
  'failed',
  'unknown',
  'processed',
]);
const requiredCommentStatus = (row: Record<string, SQLOutputValue>): CommentStatus => {
  const value = requiredText(row, 'status');
  if (!commentStatuses.has(value as CommentStatus))
    fail('DATA_MIGRATION_INVALID', 'Invalid comment status');
  return value as CommentStatus;
};
const requiredResultStatus = (row: Record<string, SQLOutputValue>): ResultRow['status'] => {
  const value = requiredText(row, 'status');
  if (value === 'pending' || value === 'processed' || value === 'needs_clarification') return value;
  return fail('DATA_MIGRATION_INVALID', 'Invalid comment result status');
};
function parseCommentRow(row: Record<string, SQLOutputValue>): CommentRow {
  return {
    id: requiredText(row, 'id'),
    doc_id: requiredText(row, 'doc_id'),
    quote: requiredText(row, 'quote'),
    body: requiredText(row, 'body'),
    from_pos: requiredNumber(row, 'from_pos'),
    to_pos: requiredNumber(row, 'to_pos'),
    doc_version: requiredNumber(row, 'doc_version'),
    status: requiredCommentStatus(row),
    request_id: nullableText(row, 'request_id'),
    context_before: nullableText(row, 'context_before'),
    context_after: nullableText(row, 'context_after'),
    created_at: nullableText(row, 'created_at'),
  };
}
function parseResultRow(row: Record<string, SQLOutputValue>): ResultRow {
  const suggestionIds = requiredText(row, 'suggestion_ids');
  let decoded: unknown;
  try {
    decoded = JSON.parse(suggestionIds);
  } catch {
    return fail('DATA_MIGRATION_INVALID', 'Invalid comment suggestion IDs');
  }
  if (
    !Array.isArray(decoded) ||
    decoded.some((value) => !Number.isSafeInteger(value) || value <= 0)
  )
    fail('DATA_MIGRATION_INVALID', 'Invalid comment suggestion IDs');
  return {
    comment_id: requiredText(row, 'comment_id'),
    suggestion_ids: suggestionIds,
    status: requiredResultStatus(row),
    reason: nullableText(row, 'reason'),
    operation_id: nullableText(row, 'operation_id'),
    updated_at: nullableText(row, 'updated_at'),
  };
}
function contextFor(doc: string, from: number, to: number) {
  return {
    before: doc.slice(0, from).slice(-CONTEXT),
    after: doc.slice(to, to + CONTEXT),
  };
}

export class CommentStore {
  ownsDatabase: boolean;
  db: DatabaseSync;

  constructor(database: string | DatabaseSync) {
    this.ownsDatabase = typeof database === 'string';
    const databasePath = typeof database === 'string' ? database : undefined;
    this.db = databasePath
      ? new DatabaseSync(databasePath, { timeout: 5000 })
      : (database as DatabaseSync);
    if (!this.db?.prepare || !this.db?.exec)
      throw new TypeError('CommentStore requires a database path or SQLite connection');
    if (this.ownsDatabase) {
      try {
        migrateDatabase(this.db, path.dirname(path.resolve(databasePath!)), {
          journalMode: true,
          databasePath: databasePath!,
        });
      } catch (error) {
        this.db.close();
        throw error;
      }
    } else this.db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000');
  }
  close() {
    if (this.ownsDatabase) this.db.close();
  }
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (e) {
      try {
        this.db.exec('ROLLBACK');
      } catch {}
      throw e;
    }
  }
  create({
    docId,
    quote,
    body,
    anchor,
  }: Pick<CommentInput, 'docId' | 'quote' | 'body' | 'anchor'>) {
    if (!nonempty(docId)) fail('INVALID_INPUT', 'Comment document is required');
    return this.transaction(() => {
      const row = this.db
        .prepare('SELECT version,content FROM review_documents WHERE id=?')
        .get(docId) as { version: number; content: string } | undefined;
      if (!row) return fail('DOCUMENT_NOT_FOUND', 'Document not found');
      const document: ReviewDocument = {
        id: docId,
        title: '',
        content: row.content,
        version: row.version,
        suggestions: [],
        comments: [],
      };
      const { comment } = createComment(
        document,
        { quote, body, anchor },
        { createId, createdAt: () => new Date().toISOString() },
      );
      this.db
        .prepare(
          'INSERT INTO space_comments (id,doc_id,quote,body,from_pos,to_pos,doc_version,status,request_id,context_before,context_after,created_at) VALUES (?,?,?,?,?,?,?,?,NULL,?,?,?)',
        )
        .run(
          comment.id,
          docId,
          comment.quote,
          comment.body,
          comment.anchor.from,
          comment.anchor.to,
          comment.anchor.version,
          comment.status,
          comment.contextBefore,
          comment.contextAfter,
          comment.createdAt,
        );
      return {
        id: comment.id,
        docId,
        quote: comment.quote,
        body: comment.body,
        anchor: comment.anchor,
        status: comment.status,
        stale: false,
        createdAt: comment.createdAt,
      };
    });
  }
  delete({ docId, commentId }: { docId: string; commentId: string }) {
    if (!nonempty(docId) || !nonempty(commentId))
      fail('INVALID_INPUT', 'Comment id and document are required');
    return this.transaction(() => {
      const row = this.db
        .prepare('SELECT id,doc_id,status FROM space_comments WHERE id=? AND doc_id=?')
        .get(commentId, docId) as { id: string; status: string } | undefined;
      deleteComment(
        { id: docId, comments: row ? [{ id: row.id, status: row.status as CommentStatus }] : [] },
        commentId,
      );
      this.db.prepare('DELETE FROM space_comment_results WHERE comment_id=?').run(commentId);
      this.db.prepare('DELETE FROM space_comments WHERE id=? AND doc_id=?').run(commentId, docId);
      return { id: commentId, deleted: true };
    });
  }
  deleteDocument(docId: string) {
    if (!nonempty(docId)) fail('INVALID_INPUT', 'Document ID is required');
    return this.transaction(() => {
      if (
        this.db
          .prepare("SELECT id FROM space_comments WHERE doc_id=? AND status='sending' LIMIT 1")
          .get(docId)
      )
        fail('COMMENT_BUSY', 'A comment for this document is being sent');
      this.db.prepare('DELETE FROM space_comments WHERE doc_id=?').run(docId);
      this.db.prepare('DELETE FROM space_comment_sends WHERE doc_id=?').run(docId);
      this.db.prepare('DELETE FROM space_comment_results WHERE doc_id=?').run(docId);
      this.db.prepare('DELETE FROM space_comment_completions WHERE doc_id=?').run(docId);
      return { docId, deleted: true };
    });
  }
  list(docId: string) {
    const document = this.db
      .prepare('SELECT version,content FROM review_documents WHERE id=?')
      .get(docId) as { version: number; content: string } | undefined;
    if (!document) return fail('DOCUMENT_NOT_FOUND', 'Document not found');
    const doc = document.content;
    const backfill = this.db.prepare(
      'UPDATE space_comments SET context_before=?,context_after=? WHERE id=?',
    );
    const results = new Map(
      this.db
        .prepare('SELECT * FROM space_comment_results WHERE doc_id=?')
        .all(docId)
        .map(parseResultRow)
        .map((row) => [row.comment_id, row]),
    );
    return this.db
      .prepare('SELECT * FROM space_comments WHERE doc_id=? ORDER BY rowid')
      .all(docId)
      .map(parseCommentRow)
      .map((r) => {
        let contextBefore = r.context_before || '',
          contextAfter = r.context_after || '';
        // Comments created before context columns existed can be backfilled while
        // their stored coordinates still match the current accepted text.
        if (!contextBefore && !contextAfter && r.from_pos >= 0 && r.to_pos <= doc.length) {
          try {
            if (doc.slice(r.from_pos, r.to_pos) === r.quote) {
              const context = contextFor(doc, r.from_pos, r.to_pos);
              contextBefore = context.before;
              contextAfter = context.after;
              backfill.run(contextBefore, contextAfter, r.id);
            }
          } catch {}
        }
        const resolved = resolveCommentAnchor(
          doc,
          {
            quote: r.quote,
            anchor: { from: r.from_pos, to: r.to_pos, version: r.doc_version },
            contextBefore,
            contextAfter,
          },
          document.version,
        );
        const state = results.get(r.id);
        const suggestionIds: string[] = state
          ? parseSuggestionIds(state.suggestion_ids).map(String)
          : [];
        const suggestions = suggestionIds
          .map((id) =>
            this.db
              .prepare('SELECT id,status FROM review_suggestions WHERE id=? AND doc_id=?')
              .get(Number(id), String(r.doc_id)),
          )
          .filter(Boolean);
        return {
          id: r.id,
          docId: r.doc_id,
          quote: r.quote,
          body: r.body,
          anchor: { from: r.from_pos, to: r.to_pos, version: r.doc_version },
          resolved,
          status: r.status,
          stale: resolved === null,
          requestId: r.request_id,
          createdAt: r.created_at || null,
          processing: {
            status: state?.status ?? (r.status === 'processed' ? 'processed' : 'pending'),
            suggestionIds,
            suggestions,
            reason: state?.reason ?? null,
            operationId: state?.operation_id ?? null,
            updatedAt: state?.updated_at ?? null,
          },
        };
      });
  }
  /** Add suggestion associations without settling a comment; batches use this
   * inside the same transaction as the suggestions they answer. */
  recordSuggestions({ docId, commentId, suggestionIds, operationId }: LinkSuggestionsInput) {
    if (
      !nonempty(docId) ||
      !nonempty(commentId) ||
      !Array.isArray(suggestionIds) ||
      !suggestionIds.length
    )
      fail('INVALID_INPUT', 'Document, comment and suggestions are required');
    if (
      suggestionIds.some((id) => !Number.isSafeInteger(id) || id <= 0) ||
      new Set(suggestionIds).size !== suggestionIds.length
    )
      fail('INVALID_INPUT', 'Comment suggestion IDs must be unique positive integers');
    return this.transaction(() =>
      this.recordSuggestionsInTransaction({ docId, commentId, suggestionIds, operationId }),
    );
  }
  recordSuggestionsInTransaction({
    docId,
    commentId,
    suggestionIds,
    operationId,
  }: LinkSuggestionsInput) {
    const comment = this.db
      .prepare('SELECT id,status FROM space_comments WHERE id=? AND doc_id=?')
      .get(commentId, docId) as { id: string; status: string } | undefined;
    if (!comment) return fail('COMMENT_NOT_FOUND', 'Comment not found', { commentId });
    if (comment.status === 'sending') fail('COMMENT_BUSY', 'Comment is being sent', { commentId });
    const suggestionExists = this.db.prepare(
      'SELECT id FROM review_suggestions WHERE id=? AND doc_id=?',
    );
    for (const suggestionId of suggestionIds)
      if (!suggestionExists.get(suggestionId, docId))
        fail('SUGGESTION_NOT_FOUND', 'Suggestion does not belong to this document', {
          commentId,
          suggestionId,
        });
    const prior = this.db
      .prepare('SELECT suggestion_ids,operation_id FROM space_comment_results WHERE comment_id=?')
      .get(commentId) as { suggestion_ids: string; operation_id: string | null } | undefined;
    const existing = prior ? parseSuggestionIds(prior.suggestion_ids) : [];
    const allPresent = suggestionIds.every((id) => existing.includes(id));
    const merged = [...new Set([...existing, ...suggestionIds])].sort((a, b) => a - b);
    if (!allPresent) {
      this.db
        .prepare(
          `INSERT INTO space_comment_results(comment_id,doc_id,suggestion_ids,operation_id,updated_at,status,reason) VALUES(?,?,?,?,?,'pending',NULL) ON CONFLICT(comment_id) DO UPDATE SET suggestion_ids=excluded.suggestion_ids,operation_id=excluded.operation_id,updated_at=excluded.updated_at,status='pending',reason=NULL`,
        )
        .run(
          commentId,
          docId,
          JSON.stringify(merged),
          nonempty(operationId) ? operationId : prior?.operation_id || `batch:${suggestionIds[0]}`,
          new Date().toISOString(),
        );
      this.db
        .prepare("UPDATE space_comments SET status='pending' WHERE id=? AND doc_id=?")
        .run(commentId, docId);
    }
    return { commentId, suggestionIds: merged, replay: allPresent };
  }
  completeProcessing({ docId, operationId, results }: CompletionInput) {
    return this.transaction(() =>
      this.completeProcessingInTransaction({ docId, operationId, results }),
    );
  }
  completeProcessingInTransaction({ docId, operationId, results }: CompletionInput) {
    if (!nonempty(docId) || !nonempty(operationId) || !Array.isArray(results) || !results.length)
      fail('INVALID_INPUT', 'Document, operation ID and comment results are required');
    const normalized = results
      .map((result) => ({
        commentId: result?.commentId,
        suggestionIds: [...(result?.suggestionIds || [])].sort((a, b) => a - b),
      }))
      .sort((a, b) => String(a.commentId).localeCompare(String(b.commentId)));
    if (
      normalized.some((x) => !nonempty(x.commentId)) ||
      new Set(normalized.map((x) => x.commentId)).size !== normalized.length
    )
      fail('INVALID_INPUT', 'Comment IDs must be non-empty and unique');
    for (const result of normalized) {
      if (
        result.suggestionIds.some((id) => !Number.isSafeInteger(id) || id <= 0) ||
        new Set(result.suggestionIds).size !== result.suggestionIds.length
      )
        fail('INVALID_INPUT', 'Comment suggestion IDs must be unique positive integers');
    }
    const normalizedResults = normalized;
    const fingerprint = digest({ docId, results: normalizedResults });
    const prior = this.db
      .prepare('SELECT fingerprint,result FROM space_comment_completions WHERE id=?')
      .get(operationId) as { fingerprint: string; result: string } | undefined;
    if (prior) {
      if (prior.fingerprint !== fingerprint)
        fail('OPERATION_ID_CONFLICT', 'Completion ID already used');
      return { ...parseCompletionResult(prior.result), replay: true };
    }
    const suggestionExists = this.db.prepare(
      'SELECT id FROM review_suggestions WHERE id=? AND doc_id=?',
    );
    for (const result of normalizedResults) {
      const comment = this.db
        .prepare('SELECT id,status FROM space_comments WHERE id=? AND doc_id=?')
        .get(result.commentId, docId) as { id: string; status: string } | undefined;
      if (!comment)
        return fail('COMMENT_NOT_FOUND', 'Comment not found', { commentId: result.commentId });
      if (comment.status === 'processed')
        fail('COMMENT_ALREADY_PROCESSED', 'Comment was already processed', {
          commentId: result.commentId,
        });
      if (result.suggestionIds.length)
        for (const suggestionId of result.suggestionIds) {
          if (!suggestionExists.get(suggestionId, docId))
            fail('SUGGESTION_NOT_FOUND', 'Suggestion does not belong to this document', {
              commentId: result.commentId,
              suggestionId,
            });
        }
    }
    const updatedAt = new Date().toISOString();
    const upsert = this.db.prepare(
      `INSERT INTO space_comment_results(comment_id,doc_id,suggestion_ids,operation_id,updated_at,status,reason) VALUES(?,?,?,?,?,?,NULL) ON CONFLICT(comment_id) DO UPDATE SET suggestion_ids=excluded.suggestion_ids,operation_id=excluded.operation_id,updated_at=excluded.updated_at,status=excluded.status,reason=NULL`,
    );
    const updateStatus = this.db.prepare(
      'UPDATE space_comments SET status=? WHERE id=? AND doc_id=?',
    );
    for (const result of normalizedResults) {
      upsert.run(
        result.commentId,
        docId,
        JSON.stringify(result.suggestionIds),
        operationId,
        updatedAt,
        result.suggestionIds.length ? 'processed' : 'pending',
      );
      updateStatus.run(
        result.suggestionIds.length ? 'processed' : 'pending',
        result.commentId,
        docId,
      );
    }
    const result = {
      docId,
      operationId,
      results: normalizedResults.map(({ commentId, suggestionIds }) => ({
        commentId,
        suggestionIds,
      })),
    };
    this.db
      .prepare(
        'INSERT INTO space_comment_completions(id,fingerprint,doc_id,result,created_at) VALUES(?,?,?,?,?)',
      )
      .run(operationId, fingerprint, docId, JSON.stringify(result), updatedAt);
    return { ...result, replay: false };
  }
  /**
   * Link one suggestion to the comment it answers and settle the comment.
   * Existing links are kept so a comment that needs several edits can be
   * settled one suggestion at a time; linking the same suggestion twice is a
   * no-op, which makes a retried `space_suggest` safe.
   */
  linkSuggestion({ docId, commentId, suggestionId, operationId }: LinkSuggestionInput) {
    if (
      !nonempty(docId) ||
      !nonempty(commentId) ||
      !Number.isSafeInteger(suggestionId) ||
      suggestionId <= 0
    )
      fail('INVALID_INPUT', 'Document, comment and suggestion are required');
    return this.transaction(() => {
      if (
        !this.db
          .prepare('SELECT id FROM space_comments WHERE id=? AND doc_id=?')
          .get(commentId, docId)
      )
        fail('COMMENT_NOT_FOUND', 'Comment not found', { commentId });
      if (
        !this.db
          .prepare('SELECT id FROM review_suggestions WHERE id=? AND doc_id=?')
          .get(suggestionId, docId)
      )
        fail('SUGGESTION_NOT_FOUND', 'Suggestion does not belong to this document', {
          suggestionId,
        });
      const prior = this.db
        .prepare('SELECT suggestion_ids,operation_id FROM space_comment_results WHERE comment_id=?')
        .get(commentId) as { suggestion_ids: string; operation_id: string | null } | undefined;
      const existing = prior ? parseSuggestionIds(prior.suggestion_ids) : [];
      const replay = existing.includes(suggestionId);
      const suggestionIds = replay ? existing : [...existing, suggestionId].sort((a, b) => a - b);
      if (!replay)
        this.db
          .prepare(
            "INSERT INTO space_comment_results(comment_id,doc_id,suggestion_ids,operation_id,updated_at,status,reason) VALUES(?,?,?,?,?,'processed',NULL) ON CONFLICT(comment_id) DO UPDATE SET suggestion_ids=excluded.suggestion_ids,operation_id=excluded.operation_id,updated_at=excluded.updated_at,status='processed',reason=NULL",
          )
          .run(
            commentId,
            docId,
            JSON.stringify(suggestionIds),
            nonempty(operationId) ? operationId : prior?.operation_id || `link:${suggestionId}`,
            new Date().toISOString(),
          );
      else
        this.db
          .prepare(
            "UPDATE space_comment_results SET status='processed',reason=NULL WHERE comment_id=?",
          )
          .run(commentId);
      this.db
        .prepare("UPDATE space_comments SET status='processed' WHERE id=? AND doc_id=?")
        .run(commentId, docId);
      return { commentId, suggestionIds, replay };
    });
  }
  findSend(operationId: string) {
    if (!nonempty(operationId)) return undefined;
    const row = this.db
      .prepare('SELECT session_id,status,doc_id FROM space_comment_sends WHERE id=?')
      .get(operationId);
    return row ? { sessionId: row.session_id, status: row.status, docId: row.doc_id } : undefined;
  }
  prepareSend({ docId, commentIds, sessionId, operationId }: SendInput) {
    if (
      !nonempty(docId) ||
      !nonempty(sessionId) ||
      !nonempty(operationId) ||
      !Array.isArray(commentIds) ||
      !commentIds.length ||
      commentIds.some((x) => !nonempty(x)) ||
      new Set(commentIds).size !== commentIds.length
    )
      fail('INVALID_INPUT', 'Choose comments and a current session');
    const fp = digest({ docId, commentIds, sessionId });
    return this.transaction(() => {
      const prior = this.db
        .prepare('SELECT * FROM space_comment_sends WHERE id=?')
        .get(operationId) as { fingerprint: string; payload: string; status: string } | undefined;
      if (prior) {
        if (prior.fingerprint !== fp) fail('OPERATION_ID_CONFLICT', 'Send ID already used');
        return {
          requestId: operationId,
          sessionId,
          comments: parseCommentPayload(prior.payload),
          status: prior.status,
          replay: true,
        };
      }
      const all = this.list(docId),
        selectedRows = commentIds.map((id) => all.find((x) => x.id === id));
      if (selectedRows.some((x) => !x)) return fail('COMMENT_NOT_FOUND', 'Comment not found');
      const selected = selectedRows.filter((x): x is NonNullable<typeof x> => Boolean(x));
      if (selected.some((x) => !['pending', 'failed'].includes(x.status)))
        fail(
          'COMMENT_NOT_SENDABLE',
          'Comment is currently sending, awaiting Agent processing, or already processed',
        );
      const payload = selected.map(({ id, docId, quote, body, anchor, stale }) => ({
        id,
        docId,
        quote,
        body,
        anchor,
        stale,
      }));
      this.db
        .prepare('INSERT INTO space_comment_sends VALUES (?,?,?,?,?,?,NULL)')
        .run(operationId, fp, sessionId, docId, JSON.stringify(payload), 'sending');
      const update = this.db.prepare(
        "UPDATE space_comments SET status='sending',request_id=? WHERE id=?",
      );
      for (const id of commentIds) update.run(operationId, id);
      return {
        requestId: operationId,
        sessionId,
        comments: payload,
        status: 'sending',
        replay: false,
      };
    });
  }
  finishSend({ operationId, status, error = null }: FinishSendInput) {
    if (!['sent', 'failed', 'unknown'].includes(status))
      fail('INVALID_INPUT', 'Invalid send status');
    return this.transaction(() => {
      const row = this.db
        .prepare('SELECT * FROM space_comment_sends WHERE id=?')
        .get(operationId) as { status: string } | undefined;
      if (!row) return fail('SEND_NOT_FOUND', 'Send not found');
      if (row.status !== 'sending') {
        if (row.status === status) return { requestId: operationId, status };
        fail('SEND_CONFLICT', 'Send already resolved');
      }
      this.db
        .prepare('UPDATE space_comment_sends SET status=?,error=? WHERE id=?')
        .run(status, error === null ? null : String(error).slice(0, 1000), operationId);
      this.db
        .prepare('UPDATE space_comments SET status=? WHERE request_id=?')
        .run(status, operationId);
      return { requestId: operationId, status };
    });
  }
  markInterruptedUnknown() {
    return this.transaction(() => {
      this.db.prepare("UPDATE space_comments SET status='unknown' WHERE status='sending'").run();
      this.db
        .prepare(
          "UPDATE space_comment_sends SET status='unknown',error='interrupted' WHERE status='sending'",
        )
        .run();
    });
  }
}
