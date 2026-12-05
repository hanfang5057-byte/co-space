import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { SpaceRepository } from './space-repository.js';

export const SPACE_ID = 'personal';

function titleFor(content, id) {
  const heading = content.match(/^#{1,6}\s+(.+)$/m)?.[1];
  return (heading || content.trim().split(/\r?\n/)[0] || id).replace(/[*_`~\[\]#>]/g, '').slice(0, 100);
}

export function documentFromMarkdown(text) {
  if (typeof text !== 'string') throw Object.assign(new Error('text must be a string'), { code: 'INVALID_INPUT' });
  return text;
}

// A new human-created document carries its title as the leading heading; the
// body stays empty and later changes still go through suggestions.
export function documentWithTitle(title) {
  if (typeof title !== 'string' || !title.trim()) throw Object.assign(new Error('title must be a non-empty string'), { code: 'INVALID_INPUT' });
  const text = title.trim().slice(0, 100);
  return `# ${text}\n\n\n`;
}

export class SpaceService {
  constructor(home, options) {
    if (typeof home !== 'string' || !home) throw new Error('Space home is required');
    this.home = path.resolve(home);
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    const databaseFile = path.join(this.home, 'review.sqlite');
    this.repository = new SpaceRepository(databaseFile, options);
    this.changeListeners = new Set();
    this.changeCursor = 0;
    this.changeBuffer = [];
  }
  close() { this.changeListeners.clear(); this.repository.close(); }
  listSpaces() { return [{ id: SPACE_ID, name: 'Space' }]; }
  listDocuments() {
    return this.repository.listDocuments().map(row => ({ id: row.id, title: titleFor(row.content, row.id), version: row.version, revision: row.ui_revision, pending: row.pending, createdAt: row.created_at || null, updatedAt: row.updated_at || null }));
  }
  getDocumentSummaries() {
    return this.repository.getDocumentSummaries().map(row => ({ id: row.id, version: row.version, revision: row.ui_revision, pending: row.pending, createdAt: row.created_at || null, updatedAt: row.updated_at || null }));
  }
  getTreeSnapshot() { const tree=this.repository.treeSnapshot(); return {...tree,documents:this.listDocuments()}; }
  moveNode(input) { const result=this.repository.moveNode(input); this.#publishTree(result.treeRevision); return result; }
  deleteFolder(input) { const result=this.repository.deleteFolder(input); this.#publishTree(result.treeRevision); return result; }
  renameFolder(input) { const result=this.repository.renameFolder(input); this.#publishTree(result.treeRevision); return result; }
  #publishTree(treeRevision) { const event={cursor:++this.changeCursor,type:'tree.changed',treeRevision}; this.changeBuffer.push(event);if(this.changeBuffer.length>512)this.changeBuffer.shift();for(const listener of this.changeListeners){try{listener(event)}catch{}} }
  getDocumentRevision(id) { return this.repository.getDocumentRevision(id); }
  subscribeChanges(listener) { this.changeListeners.add(listener); return () => this.changeListeners.delete(listener); }
  #publish(documentId, revision, kinds, deleted = false) {
    const event = { cursor: ++this.changeCursor, documentId, revision, kinds, ...(deleted ? { deleted: true } : {}) };
    this.changeBuffer.push(event);
    if (this.changeBuffer.length > 512) this.changeBuffer.shift();
    for (const listener of this.changeListeners) { try { listener(event); } catch {} }
  }
  getChangesAfter(cursor) {
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > this.changeCursor) return { reset: true, cursor: this.changeCursor, events: [] };
    const oldest = this.changeBuffer[0]?.cursor ?? this.changeCursor + 1;
    if (cursor < oldest - 1) return { reset: true, cursor: this.changeCursor, events: [] };
    return { reset: false, cursor: this.changeCursor, events: this.changeBuffer.filter(event => event.cursor > cursor) };
  }
  #mutate(docId, kinds, fn) {
    if (typeof docId !== 'string' || !docId) return fn();
    const before = docId ? this.getDocumentRevision(docId) : null;
    const result = fn();
    if (docId) {
      const revision = this.getDocumentRevision(docId);
      if (revision !== null && (before === null || revision > before)) this.#publish(docId, revision, kinds);
    }
    return result;
  }
  createDocument({ id, content, title, operationId, parentId=null, baseTreeRevision }) {
    if(title!==undefined&&content!==undefined)throw Object.assign(new Error('Provide title or Markdown content, not both'),{code:'INVALID_INPUT'});
    const markdown=title===undefined?documentFromMarkdown(content):documentWithTitle(title);
    const treeBefore = this.repository.treeSnapshot().treeRevision;
    const created = this.repository.createDocumentInTree({ id, content:markdown, operationId, parentId, baseTreeRevision });
    const documentId = created.id;
    const revision = this.getDocumentRevision(documentId);
    const treeAfter = this.repository.treeSnapshot().treeRevision;
    if (treeAfter > treeBefore && revision !== null) this.#publish(documentId, revision, ['document.created']);
    if (treeAfter > treeBefore) this.#publishTree(treeAfter);
    return { ...created, title: titleFor(created.content, documentId) };
  }
  createFolder(input) {
    const treeBefore=this.repository.treeSnapshot().treeRevision;
    const result=this.repository.createFolder(input);
    const treeAfter=this.repository.treeSnapshot().treeRevision;
    if(treeAfter>treeBefore)this.#publishTree(treeAfter);
    return result;
  }
  readDocument(id) {
    const doc = this.repository.readDocument(id);
    return { ...doc, title: titleFor(doc.content, id), comments: this.repository.listComments(id) };
  }
  /**
   * Read the complete suggestion history, including decisions the UI already
   * applied. `readDocument` intentionally returns pending/conflicted records
   * only; an Agent needs the decided rows to know whether a proposal was
   * accepted or rejected.
   */
  listSuggestions(id, status = 'all') {
    return this.repository.listSuggestions(id, status);
  }
  deleteDocument(id) {
    const result = this.repository.deleteDocument(id);
    this.#publish(id, null, ['document.deleted'], true);
    return result;
  }
  propose(input) { return this.#mutate(input.docId, ['suggestions'], () => this.repository.propose(input)); }
  proposeWithComment(input) { return this.#mutate(input.docId, ['suggestions', 'comments'], () => this.repository.proposeWithComment(input)); }
  proposeBatch(input) { return this.#mutate(input.docId, ['suggestions', ...(input.commentId ? ['comments'] : [])], () => this.repository.proposeBatch(input)); }
  decide(input) { return this.#mutate(input.docId, [...(input.decision === 'accept' ? ['content'] : []), 'suggestions'], () => {
    const result = this.repository.decide(input);
    const { comments, ...document } = result.document;
    return { ...result, document: { ...document, title: titleFor(document.content, document.id), comments } };
  }); }
  decideBatch(decisions) { const list = Array.isArray(decisions) ? decisions : []; return this.#mutate(list[0]?.docId, [...(list.some(item => item.decision === 'accept') ? ['content'] : []), 'suggestions'], () => this.repository.decideBatch(decisions)); }
  updateContent(input) { return this.#mutate(input.docId, ['content'], () => this.repository.updateContent(input)); }
  createComment(input) { return this.#mutate(input.docId, ['comments'], () => this.repository.createComment(input)); }
  deleteComment(input) { return this.#mutate(input.docId, ['comments'], () => this.repository.deleteComment(input)); }
  listComments(docId) { return this.repository.listComments(docId); }
  completeCommentProcessing(input) { return this.#mutate(input.docId, ['comments', 'suggestions'], () => this.repository.completeCommentProcessing(input)); }
  linkCommentSuggestion(input) { return this.#mutate(input.docId, ['comments'], () => this.repository.linkCommentSuggestion(input)); }
  findSend(id) { return this.repository.findSend(id); }
  prepareSend(input) { return this.#mutate(input.docId, ['comments'], () => this.repository.prepareSend(input)); }
  finishSend(input) { const docId = input?.operationId ? this.repository.findSend(input.operationId)?.docId : null; return this.#mutate(docId, ['comments'], () => this.repository.finishSend(input)); }
  markInterruptedUnknown() { return this.repository.markInterruptedUnknown(); }
}
