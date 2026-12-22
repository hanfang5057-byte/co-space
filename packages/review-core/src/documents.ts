import { resolveCommentAnchor } from './comments.ts';
import { canEditDocument } from './suggestions.ts';
import {
  decodeDocumentTitle,
  documentTitle,
  encodeDocumentTitle,
  findDocumentTitle,
  MAX_DOCUMENT_TITLE_LENGTH,
  renameDocumentTitle,
  validateDocumentTitle,
} from '@cospace/document-title';
import type { ReviewDocument, TreeOrderNode, Suggestion } from './model.ts';

export {
  decodeDocumentTitle,
  documentTitle,
  encodeDocumentTitle,
  findDocumentTitle,
  MAX_DOCUMENT_TITLE_LENGTH,
  renameDocumentTitle,
  validateDocumentTitle,
};
export type { DocumentTitleRange } from '@cospace/document-title';

const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code, faultDomain: 'core' });
};

export function normalizeDocumentContent({
  content,
  title,
}: {
  content?: string;
  title?: string;
}): string {
  if (title !== undefined && content !== undefined)
    fail('INVALID_INPUT', 'Provide a title or Markdown content, not both');
  if (title !== undefined) {
    const value = validateDocumentTitle(title);
    return `# ${encodeDocumentTitle(value)}\n\n\n`;
  }
  if (typeof content !== 'string') return fail('INVALID_INPUT', 'Markdown content must be text');
  return content;
}

export function nextTreeOrder(nodes: TreeOrderNode[], parentId: string | null = null): number {
  return nodes
    .filter((node) => (node.parentId || null) === (parentId || null))
    .reduce((next, node) => Math.max(next, (node.sortOrder ?? -1) + 1), 0);
}

/** Re-derive the persisted display title from the shared content contract. */
export function syncDocumentTitle(
  document: Pick<ReviewDocument, 'id' | 'title' | 'content'>,
): void {
  document.title = documentTitle(document.content, document.title || document.id);
}

export function documentSummary(document: ReviewDocument) {
  return {
    id: document.id,
    title: documentTitle(document.content, document.title || document.id),
    version: document.version,
    revision: document.revision ?? document.version,
    pending: document.suggestions.filter((item) => ['pending', 'conflicted'].includes(item.status))
      .length,
    createdAt: document.createdAt || null,
    updatedAt: document.updatedAt || document.createdAt || null,
  };
}

export function selectReviewSuggestions(
  document: ReviewDocument,
  status: 'all' | 'pending' | 'accepted' | 'rejected' | 'conflicted' = 'pending',
): { id: string; version: number; suggestions: Suggestion[] } {
  const allowed = new Set(['all', 'pending', 'accepted', 'rejected', 'conflicted']);
  if (!allowed.has(status)) fail('INVALID_INPUT', 'Invalid suggestion status');
  const suggestions = document.suggestions.filter(
    (item) => status === 'all' || item.status === status,
  );
  return { id: document.id, version: document.version, suggestions };
}
export function presentReviewDocument(document: ReviewDocument) {
  return {
    id: document.id,
    version: document.version,
    revision: document.revision ?? document.version,
    content: document.content,
    title: documentTitle(document.content, document.title || document.id),
    createdAt: document.createdAt || null,
    updatedAt: document.updatedAt || document.createdAt || null,
    suggestions: document.suggestions.filter((item) =>
      ['pending', 'conflicted'].includes(item.status),
    ),
    comments: document.comments.map((comment) => {
      const resolved = resolveCommentAnchor(document.content, comment, document.version);
      const processing = comment.processing;
      const suggestionIds = processing.suggestionIds;
      const suggestions = suggestionIds
        .map((id) => document.suggestions.find((item) => item.id === id))
        .filter((item): item is Suggestion => item !== undefined)
        .map((item) => ({ id: item.id, status: item.status }));
      return {
        ...comment,
        // Wire compatibility aliases are derived only here, at presentation,
        // and never stored back into the authoritative domain object.
        text: comment.body,
        requestId: comment.send?.operationId,
        suggestionIds,
        resolved,
        stale: resolved === null,
        processing: {
          status: processing.status,
          suggestionIds,
          suggestions,
          reason: processing.reason,
          operationId: processing.operationId,
          updatedAt: processing.updatedAt,
        },
      };
    }),
    editable: canEditDocument(document),
  };
}
