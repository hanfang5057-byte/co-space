import { createHash } from 'node:crypto';
import { ReviewError, ReviewStore } from './review-core.js';
import { CommentStore } from './comments.js';

const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const batchOperationId = (kind, docId, commentId, operationIds) => `${kind}:${createHash('sha256').update(JSON.stringify([docId, commentId, operationIds])).digest('hex').slice(0, 48)}`;
const agentTypes = new Set(['workbuddy', 'claude', 'codex', 'deepseek', 'glm', 'agent']);
const normalizeAgent = value => { const key = typeof value === 'string' ? value.trim().toLowerCase() : ''; return agentTypes.has(key) ? key : 'agent'; };

/** Persistence boundary for document review data. All SQL stays behind this class. */
export class SpaceRepository {
  constructor(databaseFile) {
    this.store = new ReviewStore(databaseFile);
    this.comments = new CommentStore(this.store.db);
  }
  close() { this.comments.close(); this.store.close(); }
  createDocument(input) { return this.store.createDocument(input); }
  readDocument(id) { return this.store.readDocument(id); }
  propose(input) { return this.store.propose(input); }
  proposeWithComment(input) {
    return this.store.transaction(() => {
      const result = this.store.propose(input);
      const linked = this.comments.recordSuggestionsInTransaction({
        docId: input.docId,
        commentId: input.commentId,
        suggestionIds: [result.suggestion.id],
        operationId: batchOperationId('suggest-link', input.docId, input.commentId, [input.operationId]),
      });
      if (linked.replay) {
        const comment = this.comments.list(input.docId).find(item => item.id === input.commentId);
        return { ...result, comment: { commentId: input.commentId, suggestionIds: linked.suggestionIds, replay: true, status: comment?.status ?? 'processed' } };
      }
      const completion = this.comments.completeProcessingInTransaction({
        docId: input.docId,
        operationId: batchOperationId('suggest-complete', input.docId, input.commentId, [input.operationId]),
        results: [{ commentId: input.commentId, suggestionIds: linked.suggestionIds }],
      });
      return { ...result, comment: { ...completion.results[0], suggestionIds: linked.suggestionIds, replay: false, status: 'processed' } };
    });
  }
  proposeBatch({ docId, baseVersion, commentId, suggestions }) {
    if (!Array.isArray(suggestions) || suggestions.length < 1 || suggestions.length > 50) throw new ReviewError('INVALID_INPUT', 'Batch must contain 1 to 50 suggestions');
    const allowed = new Set(['from', 'to', 'expected', 'replacement', 'operationId', 'author', 'explanation']);
    if (suggestions.some(item => !item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).some(key => !allowed.has(key)))) throw new ReviewError('INVALID_INPUT', 'Invalid batch suggestion fields');
    if (new Set(suggestions.map(item => item.operationId)).size !== suggestions.length) throw new ReviewError('INVALID_INPUT', 'Suggestion operation IDs must be unique');
    return this.store.transaction(() => {
      const results = suggestions.map((item, index) => {
        const result = this.store.propose({ docId, baseVersion, ...item });
        return { index, operationId: item.operationId, success: true, suggestion: result.suggestion };
      });
      let comment;
      if (commentId) {
        const suggestionIds = results.map(item => item.suggestion.id);
        const linked = this.comments.recordSuggestionsInTransaction({
          docId,
          commentId,
          suggestionIds,
          operationId: batchOperationId('batch-link', docId, commentId, suggestions.map(item => item.operationId)),
        });
        const completion = this.comments.completeProcessingInTransaction({
          docId,
          operationId: batchOperationId('batch-complete', docId, commentId, suggestions.map(item => item.operationId)),
          results: [{ commentId, suggestionIds: linked.suggestionIds }],
        });
        comment = { ...completion.results[0], suggestionIds: linked.suggestionIds, replay: linked.replay && completion.replay };
      }
      return { docId, baseVersion, results, ...(comment ? { comment: { ...comment, status: 'processed' } } : {}) };
    });
  }
  decideBatch(decisions) {
    if (!Array.isArray(decisions) || decisions.length < 1 || decisions.length > 50) throw new ReviewError('INVALID_INPUT', 'Batch must contain 1 to 50 decisions');
    if (new Set(decisions.map(item => item.suggestionId)).size !== decisions.length || new Set(decisions.map(item => item.operationId)).size !== decisions.length) throw new ReviewError('INVALID_INPUT', 'Decision suggestion IDs and operation IDs must be unique');
    if (new Set(decisions.map(item => item.docId)).size !== 1) throw new ReviewError('INVALID_INPUT', 'All decisions must target one document');
    return this.store.transaction(() => decisions.map(item => this.store.decide(item)));
  }
  decide(input) { return this.store.decide(input); }
  updateContent(input) { return this.store.updateContent(input); }
  createComment(input) { return this.comments.create(input); }
  deleteComment(input) { return this.comments.delete(input); }
  listComments(docId) { return this.comments.list(docId); }
  completeCommentProcessing(input) { return this.comments.completeProcessing(input); }
  linkCommentSuggestion(input) { return this.comments.linkSuggestion(input); }
  findSend(id) { return this.comments.findSend(id); }
  prepareSend(input) { return this.comments.prepareSend(input); }
  finishSend(input) { return this.comments.finishSend(input); }
  markInterruptedUnknown() { return this.comments.markInterruptedUnknown(); }
  listDocuments() {
    return this.store.db.prepare("SELECT id,content,version,ui_revision,created_at,updated_at,(SELECT COUNT(*) FROM review_suggestions s WHERE s.doc_id=d.id AND s.status IN ('pending','conflicted')) AS pending FROM review_documents d ORDER BY COALESCE(NULLIF(updated_at,''), NULLIF(created_at,'')) DESC, rowid DESC").all();
  }
  getDocumentSummaries() {
    return this.store.db.prepare("SELECT id,version,ui_revision,created_at,updated_at,(SELECT COUNT(*) FROM review_suggestions s WHERE s.doc_id=d.id AND s.status IN ('pending','conflicted')) AS pending FROM review_documents d ORDER BY COALESCE(NULLIF(updated_at,''), NULLIF(created_at,'')) DESC, rowid DESC").all();
  }
  getDocumentRevision(id) { return this.store.db.prepare('SELECT ui_revision FROM review_documents WHERE id=?').get(id)?.ui_revision ?? null; }
  listSuggestions(id, status) {
    const doc = this.readDocument(id);
    const allowed = new Set(['all', 'pending', 'accepted', 'rejected', 'conflicted']);
    if (!allowed.has(status)) fail('INVALID_INPUT', 'Invalid suggestion status');
    const rows = this.store.db.prepare('SELECT id,status,base_version,from_pos,to_pos,expected,replacement,author,explanation,created_at,created_order FROM review_suggestions WHERE doc_id=? ORDER BY created_order').all(id);
    return { id, version: doc.version, suggestions: rows.filter(row => status === 'all' || row.status === status).map(row => ({ id: row.id, status: row.status, baseVersion: row.base_version, from: row.from_pos, to: row.to_pos, expected: row.expected, replacement: row.replacement, author: normalizeAgent(row.author), explanation: row.explanation || '', createdAt: row.created_at || null, order: row.created_order })) };
  }
  deleteDocument(id) {
    if (typeof id !== 'string' || !id) fail('INVALID_INPUT', 'Document ID is required');
    const db = this.store.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!db.prepare('SELECT id FROM review_documents WHERE id=?').get(id)) fail('DOCUMENT_NOT_FOUND', 'Document not found');
      if (db.prepare("SELECT id FROM space_comments WHERE doc_id=? AND status='sending' LIMIT 1").get(id)) fail('COMMENT_BUSY', 'A comment for this document is being sent');
      db.prepare('DELETE FROM space_comments WHERE doc_id=?').run(id);
      db.prepare('DELETE FROM space_comment_sends WHERE doc_id=?').run(id);
      db.prepare('DELETE FROM space_comment_results WHERE doc_id=?').run(id);
      db.prepare('DELETE FROM space_comment_completions WHERE doc_id=?').run(id);
      db.prepare('DELETE FROM review_suggestions WHERE doc_id=?').run(id);
      db.prepare('DELETE FROM review_changes WHERE doc_id=?').run(id);
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='collaboration_instructions'").get()) {
        db.prepare('DELETE FROM collaboration_instructions WHERE scope=?').run(`doc:${id}`);
      }
      if (db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='collaboration_operations'").get()) {
        db.prepare("DELETE FROM collaboration_operations WHERE json_extract(result, '$.scope')='document' AND json_extract(result, '$.docId')=?").run(id);
      }
      db.prepare("DELETE FROM review_operations WHERE CASE WHEN json_valid(result) THEN CASE WHEN json_type(result,'$.content')='text' THEN json_extract(result,'$.id') END END=?").run(id);
      db.prepare('DELETE FROM review_documents WHERE id=?').run(id);
      db.exec('COMMIT');
      return { id, deleted: true };
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch {}
      throw error;
    }
  }
}
