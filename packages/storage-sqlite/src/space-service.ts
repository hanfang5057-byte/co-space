import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { SpaceRepository } from './space-repository.ts';
import { normalizeDocumentContent, documentTitle } from '@cospace/review-core';

export const SPACE_ID = 'personal';

type RepositoryOptions = ConstructorParameters<typeof SpaceRepository>[1];
type ChangeEvent =
  | { cursor: number; type: 'tree.changed'; treeRevision: number }
  | {
      cursor: number;
      type: 'changed';
      documentId: string;
      revision: number | null;
      kinds: string[];
      deleted?: boolean;
    };

function titleFor(content: unknown, id: string) {
  return documentTitle(String(content ?? ''), id);
}

export function documentFromMarkdown(text: string) {
  return normalizeDocumentContent({ content: text });
}

// A new human-created document carries its title as the leading heading; the
// body stays empty and later changes still go through suggestions.
export function documentWithTitle(title: string) {
  return normalizeDocumentContent({ title });
}

/** Legacy SQLite service retained for migration tooling and compatibility tests. */
export class SpaceService {
  home: string;
  repository: SpaceRepository;
  private changeListeners = new Set<(event: ChangeEvent) => void>();
  private changeCursor = 0;
  private changeBuffer: ChangeEvent[] = [];

  constructor(home: string, options?: RepositoryOptions) {
    if (typeof home !== 'string' || !home) throw new Error('Space home is required');
    this.home = path.resolve(home);
    mkdirSync(this.home, { recursive: true, mode: 0o700 });
    const databaseFile = path.join(this.home, 'review.sqlite');
    this.repository = new SpaceRepository(databaseFile, options);
  }
  close() {
    this.changeListeners.clear();
    this.repository.close();
  }
  listSpaces() {
    return [{ id: SPACE_ID, name: 'Space' }];
  }
  listDocuments() {
    return this.repository.listDocuments().map((row) => ({
      id: String(row.id),
      title: titleFor(row.content, String(row.id)),
      version: row.version,
      revision: row.ui_revision,
      pending: row.pending,
      createdAt: row.created_at || null,
      updatedAt: row.updated_at || null,
    }));
  }
  getDocumentSummaries() {
    return this.repository.getDocumentSummaries().map((row) => ({
      id: row.id,
      version: row.version,
      revision: row.ui_revision,
      pending: row.pending,
      createdAt: row.created_at || null,
      updatedAt: row.updated_at || null,
    }));
  }
  getTreeSnapshot() {
    const tree = this.repository.treeSnapshot();
    return { ...tree, documents: this.listDocuments() };
  }
  moveNode(input: Parameters<SpaceRepository['moveNode']>[0]) {
    const result = this.repository.moveNode(input);
    this.#publishTree(result.treeRevision);
    return result;
  }
  deleteFolder(input: Parameters<SpaceRepository['deleteFolder']>[0]) {
    const result = this.repository.deleteFolder(input);
    this.#publishTree(result.treeRevision);
    return result;
  }
  renameFolder(input: Parameters<SpaceRepository['renameFolder']>[0]) {
    const result = this.repository.renameFolder(input);
    this.#publishTree(result.treeRevision);
    return result;
  }
  #publishTree(treeRevision: number) {
    const event: ChangeEvent = { cursor: ++this.changeCursor, type: 'tree.changed', treeRevision };
    this.changeBuffer.push(event);
    if (this.changeBuffer.length > 512) this.changeBuffer.shift();
    for (const listener of this.changeListeners) {
      try {
        listener(event);
      } catch {}
    }
  }
  publishKernelChange({
    treeRevision,
    documentsChanged = [],
  }: {
    treeRevision?: number;
    documentsChanged?: { id: string; revision: number | null; deleted?: boolean }[];
  } = {}) {
    for (const item of documentsChanged)
      this.#publish(item.id, item.revision, ['document.changed'], item.deleted === true);
    if (typeof treeRevision === 'number' && Number.isSafeInteger(treeRevision))
      this.#publishTree(treeRevision);
  }
  getDocumentRevision(id: string) {
    return this.repository.getDocumentRevision(id);
  }
  subscribeChanges(listener: (event: ChangeEvent) => void) {
    this.changeListeners.add(listener);
    return () => this.changeListeners.delete(listener);
  }
  #publish(documentId: string, revision: number | null, kinds: string[], deleted = false) {
    const event: ChangeEvent = {
      cursor: ++this.changeCursor,
      type: 'changed',
      documentId,
      revision,
      kinds,
      ...(deleted ? { deleted: true } : {}),
    };
    this.changeBuffer.push(event);
    if (this.changeBuffer.length > 512) this.changeBuffer.shift();
    for (const listener of this.changeListeners) {
      try {
        listener(event);
      } catch {}
    }
  }
  getChangesAfter(cursor: number) {
    if (!Number.isSafeInteger(cursor) || cursor < 0 || cursor > this.changeCursor)
      return { reset: true, cursor: this.changeCursor, events: [] };
    const oldest = this.changeBuffer[0]?.cursor ?? this.changeCursor + 1;
    if (cursor < oldest - 1) return { reset: true, cursor: this.changeCursor, events: [] };
    return {
      reset: false,
      cursor: this.changeCursor,
      events: this.changeBuffer.filter((event) => event.cursor > cursor),
    };
  }
  #mutate<T>(docId: string | null | undefined, kinds: string[], fn: () => T): T {
    if (typeof docId !== 'string' || !docId) return fn();
    const before = docId ? this.getDocumentRevision(docId) : null;
    const result = fn();
    if (docId) {
      const revision = this.getDocumentRevision(docId);
      if (
        typeof revision === 'number' &&
        (before === null || (typeof before === 'number' && revision > before))
      )
        this.#publish(docId, revision, kinds);
    }
    return result;
  }
  createDocument({
    id,
    content,
    title,
    operationId,
    parentId = null,
    baseTreeRevision,
  }: {
    id: string;
    content?: string;
    title?: string;
    operationId?: string;
    parentId?: string | null;
    baseTreeRevision?: number;
  }) {
    const markdown = normalizeDocumentContent({ title, content });
    const treeBefore = Number(this.repository.treeSnapshot().treeRevision);
    const created = this.repository.createDocumentInTree({
      id,
      content: markdown,
      operationId: operationId ?? randomUUID(),
      parentId,
      baseTreeRevision,
    });
    const documentId = created.id;
    const revision = this.getDocumentRevision(documentId);
    const treeAfter = Number(this.repository.treeSnapshot().treeRevision);
    if (treeAfter > treeBefore && typeof revision === 'number')
      this.#publish(documentId, revision, ['document.created']);
    if (treeAfter > treeBefore) this.#publishTree(treeAfter);
    return { ...created, title: titleFor(created.content, documentId) };
  }
  createFolder(input: Parameters<SpaceRepository['createFolder']>[0]) {
    const treeBefore = Number(this.repository.treeSnapshot().treeRevision);
    const result = this.repository.createFolder(input);
    const treeAfter = Number(this.repository.treeSnapshot().treeRevision);
    if (treeAfter > treeBefore) this.#publishTree(treeAfter);
    return result;
  }
  readDocument(id: string) {
    const doc = this.repository.readDocument(id);
    return { ...doc, title: titleFor(doc.content, id), comments: this.repository.listComments(id) };
  }
  /**
   * Read the complete suggestion history, including decisions the UI already
   * applied. `readDocument` intentionally returns pending/conflicted records
   * only; an Agent needs the decided rows to know whether a proposal was
   * accepted or rejected.
   */
  listSuggestions(
    id: string,
    status: 'all' | 'pending' | 'accepted' | 'rejected' | 'conflicted' = 'all',
  ) {
    return this.repository.listSuggestions(id, status);
  }
  deleteDocument(id: string) {
    const result = this.repository.deleteDocument(id);
    this.#publish(id, null, ['document.deleted'], true);
    return result;
  }
  propose(input: Parameters<SpaceRepository['propose']>[0]) {
    return this.#mutate(input.docId, ['suggestions'], () => this.repository.propose(input));
  }
  proposeWithComment(input: Parameters<SpaceRepository['proposeWithComment']>[0]) {
    return this.#mutate(input.docId, ['suggestions', 'comments'], () =>
      this.repository.proposeWithComment(input),
    );
  }
  proposeBatch(input: Parameters<SpaceRepository['proposeBatch']>[0]) {
    return this.#mutate(
      input.docId,
      ['suggestions', ...(input.commentId ? ['comments'] : [])],
      () => this.repository.proposeBatch(input),
    );
  }
  decide(input: Parameters<SpaceRepository['decide']>[0]) {
    return this.#mutate(
      input.docId,
      [...(input.decision === 'accept' ? ['content'] : []), 'suggestions'],
      () => {
        const result = this.repository.decide(input);
        const { comments, ...document } = result.document;
        return {
          ...result,
          document: { ...document, title: titleFor(document.content, document.id), comments },
        };
      },
    );
  }
  decideBatch(decisions: Parameters<SpaceRepository['decideBatch']>[0]) {
    const list = Array.isArray(decisions) ? decisions : [];
    return this.#mutate(
      list[0]?.docId,
      [...(list.some((item) => item.decision === 'accept') ? ['content'] : []), 'suggestions'],
      () => this.repository.decideBatch(decisions),
    );
  }
  updateContent(input: Parameters<SpaceRepository['updateContent']>[0]) {
    return this.#mutate(input.docId, ['content'], () => this.repository.updateContent(input));
  }
  createComment(input: Parameters<SpaceRepository['createComment']>[0]) {
    return this.#mutate(input.docId, ['comments'], () => this.repository.createComment(input));
  }
  deleteComment(input: Parameters<SpaceRepository['deleteComment']>[0]) {
    return this.#mutate(input.docId, ['comments'], () => this.repository.deleteComment(input));
  }
  listComments(docId: string) {
    return this.repository.listComments(docId);
  }
  completeCommentProcessing(input: Parameters<SpaceRepository['completeCommentProcessing']>[0]) {
    return this.#mutate(input.docId, ['comments', 'suggestions'], () =>
      this.repository.completeCommentProcessing(input),
    );
  }
  linkCommentSuggestion(input: Parameters<SpaceRepository['linkCommentSuggestion']>[0]) {
    return this.#mutate(input.docId, ['comments'], () =>
      this.repository.linkCommentSuggestion(input),
    );
  }
  findSend(id: string) {
    return this.repository.findSend(id);
  }
  prepareSend(input: Parameters<SpaceRepository['prepareSend']>[0]) {
    return this.#mutate(input.docId, ['comments'], () => this.repository.prepareSend(input));
  }
  finishSend(input: Parameters<SpaceRepository['finishSend']>[0]) {
    const docId = input?.operationId ? this.repository.findSend(input.operationId)?.docId : null;
    return this.#mutate(docId == null ? null : String(docId), ['comments'], () =>
      this.repository.finishSend(input),
    );
  }
  markInterruptedUnknown() {
    return this.repository.markInterruptedUnknown();
  }
}
