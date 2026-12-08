import { createHash } from 'node:crypto';
import { createId } from '@cospace/id';
import type { DatabaseSync } from 'node:sqlite';
import { ReviewError, ReviewStore } from './review-core.ts';
import { CommentStore } from './comments.ts';
import {
  validateSuggestionBatch,
  validateDecisionBatch,
  evaluateSuggestionBatch,
  normalizeSuggestionMetadata,
  applyTreeCommand,
  validateTreeParent,
  nextTreeOrder,
  selectSuggestions,
  assertDocumentCanBeDeleted,
} from '@cospace/review-core';
import type {
  CreateFolderInput,
  CreateDocumentInput,
  TreeMutationInput,
  SuggestionInput,
  SuggestionBatchInput,
  DecisionInput,
  CommentInput,
  SendInput,
  ReviewTreeNode,
  ReviewTree,
  Suggestion,
} from '@cospace/review-core';

const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code });
};
const batchOperationId = (kind: string, docId: string, commentId: string, operationIds: string[]) =>
  `${kind}:${createHash('sha256')
    .update(JSON.stringify([docId, commentId, operationIds]))
    .digest('hex')
    .slice(0, 48)}`;

/** Legacy persistence boundary retained for migration tooling and compatibility tests. */
export class SpaceRepository {
  store: ReviewStore;
  comments: CommentStore;
  constructor(databaseFile: string, options: ConstructorParameters<typeof ReviewStore>[1] = {}) {
    this.store = new ReviewStore(databaseFile, options);
    this.store.db
      .prepare("INSERT OR IGNORE INTO space_tree_meta(key,value) VALUES('tree_revision',0)")
      .run();
    this.comments = new CommentStore(this.store.db);
  }
  close() {
    this.comments.close();
    this.store.close();
  }
  createDocument(input: CreateDocumentInput & { id?: string }) {
    return this.createDocumentInTree({
      ...input,
      content: input.content ?? '',
      id: input.id ?? createId(),
    });
  }
  createDocumentInTree({
    id,
    content,
    operationId,
    parentId = null,
    baseTreeRevision,
  }: {
    id: string;
    content: string;
    operationId: string;
    parentId?: string | null;
    baseTreeRevision?: number;
  }) {
    const db = this.store.db;
    return this.store.transaction(() => {
      const payload = { action: 'create', ...(id === undefined ? {} : { id }), content, parentId };
      const fingerprint = createHash('sha256').update(JSON.stringify(payload)).digest('hex');
      const existing = db
        .prepare('SELECT fingerprint,result FROM review_operations WHERE id=?')
        .get(operationId) as { fingerprint: string; result: string } | undefined;
      if (existing) {
        const result = JSON.parse(existing.result);
        // Accept operation records written before the daemon owned ID generation.
        const legacy = createHash('sha256')
          .update(JSON.stringify({ action: 'create', id: result.id, content, parentId }))
          .digest('hex');
        const olderLegacy =
          parentId === null
            ? createHash('sha256')
                .update(JSON.stringify({ action: 'create', id: result.id, content }))
                .digest('hex')
            : null;
        if (
          existing.fingerprint !== fingerprint &&
          existing.fingerprint !== legacy &&
          existing.fingerprint !== olderLegacy
        )
          throw new ReviewError('OPERATION_ID_CONFLICT', 'Operation ID reused');
        if (existing.fingerprint !== fingerprint)
          db.prepare('UPDATE review_operations SET fingerprint=? WHERE id=?').run(
            fingerprint,
            operationId,
          );
        return result;
      }
      const revision =
        db.prepare("SELECT value FROM space_tree_meta WHERE key='tree_revision'").get()?.value ?? 0;
      if (baseTreeRevision !== undefined && baseTreeRevision !== revision)
        throw Object.assign(new Error('目录已被其他窗口修改，请刷新后重试'), {
          code: 'TREE_CONFLICT',
        });
      const documentId = id ?? createId();
      const tree = this.treeSnapshot();
      validateTreeParent(tree.nodes, parentId);
      const result = this.store.createDocument({ id: documentId, content, operationId });
      const order = nextTreeOrder(tree.nodes, parentId);
      const now = new Date().toISOString();
      db.prepare("INSERT INTO space_nodes VALUES(?,'document',?,?,NULL,?,?,?)").run(
        `document:${documentId}`,
        parentId,
        order,
        documentId,
        now,
        now,
      );
      db.prepare("UPDATE space_tree_meta SET value=value+1 WHERE key='tree_revision'").run();
      db.prepare('UPDATE review_operations SET fingerprint=? WHERE id=?').run(
        fingerprint,
        operationId,
      );
      return result;
    });
  }
  treeSnapshot(): Pick<ReviewTree, 'nodes' | 'treeRevision'> {
    const db = this.store.db;
    return {
      treeRevision: Number(
        db.prepare("SELECT value FROM space_tree_meta WHERE key='tree_revision'").get()?.value ?? 0,
      ),
      nodes: db
        .prepare(
          'SELECT id,kind,parent_id AS parentId,sort_order AS sortOrder,folder_name AS name,document_id AS documentId,created_at AS createdAt,updated_at AS updatedAt FROM space_nodes ORDER BY parent_id,sort_order,id',
        )
        .all() as unknown as ReviewTreeNode[],
    };
  }
  #treeWrite<T extends object>(baseTreeRevision: number | undefined, fn: (db: DatabaseSync) => T) {
    const db = this.store.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      const revision = Number(
        db.prepare("SELECT value FROM space_tree_meta WHERE key='tree_revision'").get()?.value ?? 0,
      );
      if (baseTreeRevision !== undefined && baseTreeRevision !== revision)
        throw Object.assign(new Error('目录已被其他窗口修改，请刷新后重试'), {
          code: 'TREE_CONFLICT',
          details: { currentTreeRevision: revision },
        });
      const result = fn(db);
      db.prepare("UPDATE space_tree_meta SET value=value+1 WHERE key='tree_revision'").run();
      const treeRevision = revision + 1;
      db.exec('COMMIT');
      return { ...result, treeRevision };
    } catch (e) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw e;
    }
  }
  createFolder({ parentId = null, name, baseTreeRevision, operationId }: CreateFolderInput) {
    return this.store.transaction(() =>
      this.store.operationInTransaction(
        operationId,
        { action: 'create-folder', parentId, name },
        () => {
          const db = this.store.db;
          const revision = Number(
            db.prepare("SELECT value FROM space_tree_meta WHERE key='tree_revision'").get()
              ?.value ?? 0,
          );
          if (baseTreeRevision !== undefined && baseTreeRevision !== revision)
            throw Object.assign(new Error('目录已被其他窗口修改，请刷新后重试'), {
              code: 'TREE_CONFLICT',
              details: { currentTreeRevision: revision },
            });
          const { result: rawFolder } = applyTreeCommand(this.treeSnapshot(), {
            type: 'createFolder',
            parentId,
            name,
          });
          if (!('id' in rawFolder) || rawFolder.kind !== 'folder')
            throw new Error('Folder creation returned an invalid node');
          const folder = rawFolder;
          db.prepare("INSERT INTO space_nodes VALUES(?,'folder',?,?,?,NULL,?,?)").run(
            folder.id,
            folder.parentId,
            folder.sortOrder,
            folder.name,
            folder.createdAt,
            folder.updatedAt,
          );
          db.prepare("UPDATE space_tree_meta SET value=value+1 WHERE key='tree_revision'").run();
          return { ...folder, treeRevision: revision + 1 };
        },
      ),
    );
  }
  moveNode({
    nodeId,
    parentId = null,
    beforeNodeId = null,
    baseTreeRevision,
  }: TreeMutationInput & { type: 'moveNode' }) {
    return this.#treeWrite(baseTreeRevision, (db) => {
      const { nodes, result } = applyTreeCommand(this.treeSnapshot(), {
        type: 'moveNode',
        nodeId,
        parentId,
        beforeNodeId,
      });
      const update = db.prepare(
        'UPDATE space_nodes SET parent_id=?,sort_order=?,updated_at=? WHERE id=?',
      );
      for (const node of nodes)
        if (node.id !== nodeId || node.parentId === parentId)
          update.run(
            node.parentId,
            node.sortOrder,
            node.updatedAt || new Date().toISOString(),
            node.id,
          );
      return result;
    });
  }
  deleteFolder({ nodeId, baseTreeRevision }: TreeMutationInput & { type: 'deleteFolder' }) {
    return this.#treeWrite(baseTreeRevision, (db) => {
      const { result } = applyTreeCommand(this.treeSnapshot(), { type: 'deleteFolder', nodeId });
      db.prepare('DELETE FROM space_nodes WHERE id=?').run(nodeId);
      return result;
    });
  }
  renameFolder({ nodeId, name, baseTreeRevision }: TreeMutationInput & { type: 'renameFolder' }) {
    return this.#treeWrite(baseTreeRevision, (db) => {
      const { nodes, result } = applyTreeCommand(this.treeSnapshot(), {
        type: 'renameFolder',
        nodeId,
        name,
      });
      const folder = nodes.find(
        (item): item is Extract<ReviewTreeNode, { kind: 'folder' }> =>
          item.kind === 'folder' && item.id === nodeId,
      );
      if (!folder) throw new ReviewError('FOLDER_NOT_FOUND', 'Folder not found');
      db.prepare('UPDATE space_nodes SET folder_name=?,updated_at=? WHERE id=?').run(
        folder.name,
        folder.updatedAt,
        nodeId,
      );
      return result;
    });
  }
  readDocument(id: string) {
    return this.store.readDocument(id);
  }
  propose(input: SuggestionInput) {
    return this.store.propose(input);
  }
  proposeWithComment(input: SuggestionInput & { commentId: string }) {
    return this.store.transaction(() => {
      const result = this.store.propose(input);
      const linked = this.comments.recordSuggestionsInTransaction({
        docId: input.docId,
        commentId: input.commentId,
        suggestionIds: [Number(result.suggestion.id)],
        operationId: batchOperationId('suggest-link', input.docId, input.commentId, [
          input.operationId,
        ]),
      });
      if (linked.replay) {
        const comment = this.comments.list(input.docId).find((item) => item.id === input.commentId);
        return {
          ...result,
          comment: {
            commentId: input.commentId,
            suggestionIds: linked.suggestionIds.map(String),
            replay: true,
            status: comment?.status ?? 'processed',
          },
        };
      }
      const completion = this.comments.completeProcessingInTransaction({
        docId: input.docId,
        operationId: batchOperationId('suggest-complete', input.docId, input.commentId, [
          input.operationId,
        ]),
        results: [{ commentId: input.commentId, suggestionIds: linked.suggestionIds }],
      });
      return {
        ...result,
        comment: {
          ...completion.results[0],
          suggestionIds: linked.suggestionIds.map(String),
          replay: false,
          status: 'processed',
        },
      };
    });
  }
  proposeBatch({ docId, baseVersion, commentId, suggestions }: SuggestionBatchInput) {
    validateSuggestionBatch(suggestions);
    return this.store.transaction(() => {
      const results = suggestions.map((item, index) => {
        const result = this.store.propose({ docId, baseVersion, ...item });
        return {
          index,
          operationId: item.operationId,
          success: true,
          suggestion: result.suggestion,
        };
      });
      let comment;
      if (commentId) {
        const suggestionIds = results.map((item) => Number(item.suggestion.id));
        const linked = this.comments.recordSuggestionsInTransaction({
          docId,
          commentId,
          suggestionIds,
          operationId: batchOperationId(
            'batch-link',
            docId,
            commentId,
            suggestions.map((item) => item.operationId),
          ),
        });
        const completion = this.comments.completeProcessingInTransaction({
          docId,
          operationId: batchOperationId(
            'batch-complete',
            docId,
            commentId,
            suggestions.map((item) => item.operationId),
          ),
          results: [{ commentId, suggestionIds: linked.suggestionIds }],
        });
        comment = {
          ...completion.results[0],
          suggestionIds: linked.suggestionIds.map(String),
          replay: linked.replay && completion.replay,
        };
      }
      return {
        docId,
        baseVersion,
        results,
        ...(comment ? { comment: { ...comment, status: 'processed' } } : {}),
      };
    });
  }
  decideBatch(decisions: DecisionInput[]) {
    validateDecisionBatch(decisions);
    return this.store.transaction(() => {
      const firstDecision = decisions[0];
      if (!firstDecision)
        throw new ReviewError('INVALID_INPUT', 'At least one decision is required');
      const docId = firstDecision.docId;
      const row = this.store.db
        .prepare('SELECT id,version,content FROM review_documents WHERE id=?')
        .get(docId) as { id: string; version: number; content: string } | undefined;
      if (!row) throw new ReviewError('DOCUMENT_NOT_FOUND', 'Document not found');
      const suggestions = this.store.db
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
      evaluateSuggestionBatch(
        {
          id: row.id,
          title: '',
          version: row.version,
          content: row.content,
          suggestions,
          comments: [],
        },
        decisions,
      );
      const results = decisions.map((item) => this.store.decide(item));
      return results;
    });
  }
  decide(input: DecisionInput) {
    // Keep the mutation result idempotent, but attach a fresh authoritative
    // snapshot outside the operation record so a retry can still reconcile
    // mutations that happened after the original decision.
    return this.store.transaction(() => {
      const decision = this.store.decide(input);
      return {
        ...decision,
        document: {
          ...this.store.readDocument(input.docId),
          comments: this.comments.list(input.docId),
        },
      };
    });
  }
  updateContent(input: Parameters<ReviewStore['updateContent']>[0]) {
    return this.store.updateContent(input);
  }
  createComment(input: Pick<CommentInput, 'docId' | 'quote' | 'body' | 'anchor'>) {
    return this.comments.create(input);
  }
  deleteComment(input: { docId: string; commentId: string }) {
    return this.comments.delete(input);
  }
  listComments(docId: string) {
    return this.comments.list(docId);
  }
  completeCommentProcessing(input: Parameters<CommentStore['completeProcessing']>[0]) {
    return this.comments.completeProcessing(input);
  }
  linkCommentSuggestion(input: Parameters<CommentStore['linkSuggestion']>[0]) {
    return this.comments.linkSuggestion(input);
  }
  findSend(id: string) {
    return this.comments.findSend(id);
  }
  prepareSend(input: SendInput) {
    return this.comments.prepareSend(input);
  }
  finishSend(input: Parameters<CommentStore['finishSend']>[0]) {
    return this.comments.finishSend(input);
  }
  markInterruptedUnknown() {
    return this.comments.markInterruptedUnknown();
  }
  listDocuments() {
    return this.store.db
      .prepare(
        "SELECT id,content,version,ui_revision,created_at,updated_at,(SELECT COUNT(*) FROM review_suggestions s WHERE s.doc_id=d.id AND s.status IN ('pending','conflicted')) AS pending FROM review_documents d ORDER BY COALESCE(NULLIF(updated_at,''), NULLIF(created_at,'')) DESC, rowid DESC",
      )
      .all();
  }
  getDocumentSummaries() {
    return this.store.db
      .prepare(
        "SELECT id,version,ui_revision,created_at,updated_at,(SELECT COUNT(*) FROM review_suggestions s WHERE s.doc_id=d.id AND s.status IN ('pending','conflicted')) AS pending FROM review_documents d ORDER BY COALESCE(NULLIF(updated_at,''), NULLIF(created_at,'')) DESC, rowid DESC",
      )
      .all();
  }
  getDocumentRevision(id: string) {
    const value = this.store.db
      .prepare('SELECT ui_revision FROM review_documents WHERE id=?')
      .get(id)?.ui_revision;
    return typeof value === 'number' ? value : null;
  }
  listSuggestions(id: string, status: 'all' | 'pending' | 'accepted' | 'rejected' | 'conflicted') {
    const doc = this.readDocument(id);
    const rows = this.store.db
      .prepare(
        'SELECT id,status,base_version,from_pos,to_pos,expected,replacement,author,explanation,created_at,created_order FROM review_suggestions WHERE doc_id=? ORDER BY created_order',
      )
      .all(id);
    const suggestions = rows.map((row) => ({
      id: String(row.id),
      status: row.status as Suggestion['status'],
      baseVersion: Number(row.base_version),
      from: Number(row.from_pos),
      to: Number(row.to_pos),
      expected: String(row.expected),
      replacement: String(row.replacement),
      ...normalizeSuggestionMetadata({ author: row.author, explanation: row.explanation }),
      createdAt: row.created_at == null || row.created_at === '' ? null : String(row.created_at),
      order: Number(row.created_order),
    }));
    return { id, version: doc.version, suggestions: selectSuggestions(suggestions, status) };
  }
  deleteDocument(id: string) {
    if (typeof id !== 'string' || !id) fail('INVALID_INPUT', 'Document ID is required');
    const db = this.store.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (!db.prepare('SELECT id FROM review_documents WHERE id=?').get(id))
        fail('DOCUMENT_NOT_FOUND', 'Document not found');
      db.prepare('DELETE FROM space_nodes WHERE document_id=?').run(id);
      db.prepare("UPDATE space_tree_meta SET value=value+1 WHERE key='tree_revision'").run();
      const busyComments = db
        .prepare("SELECT id,status FROM space_comments WHERE doc_id=? AND status='sending'")
        .all(id)
        .map((item) => ({ id: String(item.id), status: 'sending' as const }));
      assertDocumentCanBeDeleted({ comments: busyComments });
      db.prepare('DELETE FROM space_comments WHERE doc_id=?').run(id);
      db.prepare('DELETE FROM space_comment_sends WHERE doc_id=?').run(id);
      db.prepare('DELETE FROM space_comment_results WHERE doc_id=?').run(id);
      db.prepare('DELETE FROM space_comment_completions WHERE doc_id=?').run(id);
      db.prepare('DELETE FROM review_suggestions WHERE doc_id=?').run(id);
      db.prepare('DELETE FROM review_changes WHERE doc_id=?').run(id);
      if (
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='collaboration_instructions'",
          )
          .get()
      ) {
        db.prepare('DELETE FROM collaboration_instructions WHERE scope=?').run(`doc:${id}`);
      }
      if (
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='collaboration_operations'",
          )
          .get()
      ) {
        db.prepare(
          "DELETE FROM collaboration_operations WHERE json_extract(result, '$.scope')='document' AND json_extract(result, '$.docId')=?",
        ).run(id);
      }
      db.prepare(
        "DELETE FROM review_operations WHERE CASE WHEN json_valid(result) THEN CASE WHEN json_type(result,'$.content')='text' THEN json_extract(result,'$.id') END END=?",
      ).run(id);
      db.prepare('DELETE FROM review_documents WHERE id=?').run(id);
      db.exec('COMMIT');
      return { id, deleted: true };
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {}
      throw error;
    }
  }
}
