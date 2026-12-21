import { safeErrorCode, safeFaultDomain } from '../../../packages/diagnostics/src/index.ts';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { migrateDatabase } from '../../../packages/storage-sqlite/src/migrations/index.ts';
import {
  applySuggestionDecision,
  proposeSuggestion,
  normalizeSuggestionMetadata,
  updateDocumentContent,
  canEditDocument,
} from '@cospace/review-core';
import type {
  ReviewDocument,
  ReviewComment,
  Suggestion,
  SuggestionInput,
  DecisionInput,
} from '@cospace/review-core';

export class ReviewError extends Error {
  code: string;
  faultDomain: 'core';
  details: Record<string, unknown>;
  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.code = code;
    this.faultDomain = 'core';
    this.details = details;
  }
}
const fail = (code: string, message: string, details: Record<string, unknown> = {}): never => {
  throw new ReviewError(code, message, details);
};
const json = JSON.stringify,
  parse = JSON.parse;
const validId = (x: unknown): x is string =>
  typeof x === 'string' && x.length > 0 && x.length <= 200;
const fingerprint = (x: unknown) => createHash('sha256').update(json(x)).digest('hex');
/** Legacy SQLite review service retained for migration tooling and compatibility tests. */
export class ReviewStore {
  db: DatabaseSync;
  diagnostics: (event: string, fields?: Record<string, unknown>) => void;
  transactionDepth: number;
  constructor(
    databasePath: string,
    {
      diagnostics = () => {},
    }: { diagnostics?: (event: string, fields?: Record<string, unknown>) => void } = {},
  ) {
    this.diagnostics = (event, fields) => {
      try {
        diagnostics(event, fields);
      } catch {}
    };
    try {
      this.db = new DatabaseSync(databasePath, { timeout: 5000 });
      this.diagnostics('database.open', { outcome: 'success' });
    } catch (error) {
      this.diagnostics('database.failure', {
        level: 'error',
        outcome: 'failure',
        errorCode: safeErrorCode(error),
        faultDomain: safeFaultDomain(error),
      });
      throw error;
    }
    this.transactionDepth = 0;
    try {
      migrateDatabase(
        this.db,
        databasePath === ':memory:' ? null : path.dirname(path.resolve(databasePath)),
        { journalMode: true, databasePath, diagnostics: this.diagnostics },
      );
    } catch (error) {
      this.db.close();
      throw error;
    }
  }
  close() {
    this.db.close();
  }
  transaction<T>(fn: () => T): T {
    if (this.transactionDepth > 0) return fn();
    let begun = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      begun = true;
      this.transactionDepth++;
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      if (begun)
        try {
          this.db.exec('ROLLBACK');
        } catch {}
      if (safeFaultDomain(error) !== 'core')
        this.diagnostics('database.transaction.failure', {
          level: 'warn',
          outcome: 'failure',
          errorCode: safeErrorCode(error),
          faultDomain: safeFaultDomain(error),
        });
      throw error;
    } finally {
      if (begun) this.transactionDepth--;
    }
  }
  operation<T>(id: string, payload: unknown, fn: () => T): T {
    if (!validId(id)) fail('INVALID_INPUT', 'Stable operationId required');
    if (this.transactionDepth > 0) return this.operationInTransaction(id, payload, fn);
    return this.transaction(() => this.operationInTransaction(id, payload, fn));
  }
  operationInTransaction<T>(id: string, payload: unknown, fn: () => T): T {
    const fp = fingerprint(payload),
      old = this.db.prepare('SELECT * FROM review_operations WHERE id=?').get(id) as
        { fingerprint: string; result: string } | undefined;
    if (old) {
      if (old.fingerprint !== fp) fail('OPERATION_ID_CONFLICT', 'Operation ID reused');
      return parse(old.result) as T;
    }
    const result = fn();
    this.db.prepare('INSERT INTO review_operations VALUES(?,?,?)').run(id, fp, json(result));
    return result;
  }
  createDocument({
    id,
    content,
    operationId,
  }: {
    id: string;
    content: string;
    operationId: string;
  }) {
    if (!validId(id) || typeof content !== 'string')
      fail('INVALID_INPUT', 'Document ID and Markdown text are required');
    return this.operation(operationId, { action: 'create', id, content }, () => {
      if (this.db.prepare('SELECT id FROM review_documents WHERE id=?').get(id))
        fail('DOCUMENT_EXISTS', 'Document exists');
      const createdAt = new Date().toISOString();
      this.db
        .prepare(
          'INSERT INTO review_documents(id,version,content,created_at,updated_at) VALUES(?,0,?,?,?)',
        )
        .run(id, content, createdAt, createdAt);
      return { id, version: 0, content };
    });
  }
  canEditDocument(id: string) {
    const suggestions = this.db
      .prepare('SELECT status FROM review_suggestions WHERE doc_id=?')
      .all(id)
      .map((row) => ({
        id: '',
        status: String(row.status) as Suggestion['status'],
        baseVersion: 0,
        from: 0,
        to: 0,
        expected: '',
        replacement: '',
        order: 0,
      }));
    const hasCommentTable = this.db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='space_comments'")
      .get();
    const comments: Array<Pick<ReviewComment, 'status'>> = hasCommentTable
      ? this.db
          .prepare('SELECT id,status FROM space_comments WHERE doc_id=?')
          .all(id)
          .map((row) => ({
            id: String(row.id),
            status: String(row.status) as ReviewComment['status'],
          }))
      : [];
    return canEditDocument({ id, title: '', content: '', version: 0, suggestions, comments });
  }
  readDocument(id: string) {
    const d = this.db.prepare('SELECT * FROM review_documents WHERE id=?').get(id) as
      | {
          id: string;
          version: number;
          ui_revision: number;
          content: string;
          created_at: string | null;
          updated_at: string | null;
        }
      | undefined;
    if (!d) return fail('DOCUMENT_NOT_FOUND', 'Document not found');
    const suggestions = this.db
      .prepare(
        "SELECT * FROM review_suggestions WHERE doc_id=? AND status IN ('pending','conflicted') ORDER BY created_order",
      )
      .all(id)
      .map((s) => ({
        id: String(s.id),
        status: s.status as Suggestion['status'],
        order: Number(s.created_order),
        baseVersion: Number(s.base_version),
        from: Number(s.from_pos),
        to: Number(s.to_pos),
        expected: String(s.expected),
        replacement: String(s.replacement),
        before: s.before_context == null ? undefined : String(s.before_context),
        after: s.after_context == null ? undefined : String(s.after_context),
        ...normalizeSuggestionMetadata({ author: s.author, explanation: s.explanation }),
        createdAt: s.created_at == null || s.created_at === '' ? null : String(s.created_at),
      }));
    return {
      id: d.id,
      title: '',
      version: d.version,
      revision: d.ui_revision,
      content: d.content,
      createdAt: d.created_at || null,
      updatedAt: d.updated_at || null,
      suggestions,
      comments: [],
      editable: this.canEditDocument(id),
    };
  }
  updateContent({
    docId,
    baseVersion,
    content,
    operationId,
  }: {
    docId: string;
    baseVersion: number;
    content: string;
    operationId: string;
  }) {
    if (
      !validId(docId) ||
      !Number.isInteger(baseVersion) ||
      baseVersion < 0 ||
      typeof content !== 'string'
    )
      fail('INVALID_INPUT', 'Document, base version and Markdown content are required');
    return this.operation(operationId, { action: 'edit', docId, baseVersion, content }, () => {
      const current = this.readDocument(docId);
      const comments = this.db
        .prepare(
          "SELECT id,status FROM space_comments WHERE doc_id=? AND status IN ('pending','sending','failed','unknown')",
        )
        .all(docId)
        .map((row) => ({ id: String(row.id), status: row.status as ReviewComment['status'] }));
      const document = {
        id: docId,
        title: '',
        content: current.content,
        version: current.version,
        suggestions: current.suggestions,
        comments,
      };
      const result = updateDocumentContent(document, { baseVersion, content });
      if (result.unchanged) return result;
      const updatedAt = new Date().toISOString();
      this.db
        .prepare('UPDATE review_documents SET content=?,version=?,updated_at=? WHERE id=?')
        .run(content, result.version, updatedAt, docId);
      this.db
        .prepare(
          'INSERT INTO review_changes(doc_id,version,from_pos,to_pos,inserted_length,suggestion_order) VALUES(?,?,?,?,?,0)',
        )
        .run(docId, result.version, 0, current.content.length, content.length);
      return result;
    });
  }
  propose(input: SuggestionInput) {
    const { docId, baseVersion, from, to, expected, replacement, operationId } = input;
    const { author, explanation } = normalizeSuggestionMetadata(input);
    return this.operation(
      operationId,
      {
        action: 'propose',
        docId,
        baseVersion,
        from,
        to,
        expected,
        replacement,
        author,
        explanation,
      },
      () => {
        const current = this.readDocument(docId);
        const model: ReviewDocument = {
          id: docId,
          title: '',
          content: current.content,
          version: current.version,
          comments: [],
          suggestions: this.db
            .prepare(
              'SELECT id,status,base_version,from_pos,to_pos,expected,replacement,author,explanation,created_at,created_order FROM review_suggestions WHERE doc_id=? ORDER BY created_order',
            )
            .all(docId)
            .map((item) => ({
              id: String(item.id),
              status: item.status as Suggestion['status'],
              baseVersion: Number(item.base_version),
              from: Number(item.from_pos),
              to: Number(item.to_pos),
              expected: String(item.expected),
              replacement: String(item.replacement),
              author: item.author == null ? undefined : String(item.author),
              explanation: item.explanation == null ? undefined : String(item.explanation),
              createdAt: item.created_at == null ? null : String(item.created_at),
              order: Number(item.created_order),
            })),
        };
        const proposed = proposeSuggestion(
          model,
          { baseVersion, from, to, expected, replacement, operationId, author, explanation },
          { createId: () => `pending-${operationId}` },
        );
        const suggestion = proposed.suggestion;
        const id = String(
          this.db
            .prepare(
              'INSERT INTO review_suggestions(doc_id,status,base_version,from_pos,to_pos,expected,replacement,before_context,after_context,created_order,author,created_at,explanation) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
            )
            .run(
              docId,
              'pending',
              suggestion.baseVersion,
              suggestion.from,
              suggestion.to,
              suggestion.expected,
              suggestion.replacement,
              suggestion.before ?? null,
              suggestion.after ?? null,
              suggestion.order,
              suggestion.author ?? null,
              suggestion.createdAt ?? new Date().toISOString(),
              suggestion.explanation ?? null,
            ).lastInsertRowid,
        );
        return {
          docId,
          id,
          version: current.version,
          suggestion: {
            id,
            from: suggestion.from,
            to: suggestion.to,
            expected: suggestion.expected,
            replacement: suggestion.replacement,
            author: suggestion.author,
            explanation: suggestion.explanation,
            createdAt: suggestion.createdAt,
          },
        };
      },
    );
  }
  decide({ docId, suggestionId, decision, operationId }: DecisionInput) {
    if (!['accept', 'reject'].includes(decision)) fail('INVALID_INPUT', 'Invalid decision');
    return this.operation(operationId, { action: 'decide', docId, suggestionId, decision }, () => {
      const row = this.db.prepare('SELECT * FROM review_documents WHERE id=?').get(docId) as
        { id: string; content: string; version: number } | undefined;
      if (!row) return fail('DOCUMENT_NOT_FOUND', 'Document not found');
      const suggestions = this.db
        .prepare(
          'SELECT id,status,base_version,from_pos,to_pos,expected,replacement,created_order FROM review_suggestions WHERE doc_id=? ORDER BY created_order',
        )
        .all(docId)
        .map((item) => ({
          id: String(item.id),
          status: item.status as Suggestion['status'],
          baseVersion: Number(item.base_version),
          from: Number(item.from_pos),
          to: Number(item.to_pos),
          expected: String(item.expected),
          replacement: String(item.replacement),
          order: Number(item.created_order),
        }));
      const document: ReviewDocument = {
        id: docId,
        title: '',
        content: row.content,
        version: row.version,
        suggestions,
        comments: [],
      };
      const result = applySuggestionDecision(document, { suggestionId, decision });
      if (result.status === 'accepted' && result.change) {
        const updatedAt = new Date().toISOString();
        this.db
          .prepare('UPDATE review_documents SET content=?,version=?,updated_at=? WHERE id=?')
          .run(document.content, document.version, updatedAt, docId);
        this.db
          .prepare(
            'INSERT INTO review_changes(doc_id,version,from_pos,to_pos,inserted_length,suggestion_order) VALUES(?,?,?,?,?,?)',
          )
          .run(
            docId,
            result.version,
            result.change.from,
            result.change.to,
            result.change.insertedLength,
            result.change.suggestionOrder,
          );
      }
      for (const item of suggestions) {
        if (item.id === suggestionId)
          this.db
            .prepare('UPDATE review_suggestions SET status=? WHERE id=?')
            .run(item.status, item.id);
        else if (item.status === 'conflicted')
          this.db
            .prepare(
              "UPDATE review_suggestions SET status='conflicted' WHERE id=? AND status='pending'",
            )
            .run(item.id);
        else if (item.status === 'pending')
          this.db
            .prepare(
              "UPDATE review_suggestions SET from_pos=?,to_pos=?,base_version=? WHERE id=? AND status='pending'",
            )
            .run(item.from, item.to, item.baseVersion, item.id);
      }
      const { change: _change, ...publicResult } = result;
      return publicResult;
    });
  }
}
