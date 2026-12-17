import { resolveCommentAnchor } from './comments.ts';
import { canEditDocument } from './suggestions.ts';
import type { ReviewDocument, TreeOrderNode, Suggestion } from './model.ts';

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
    if (typeof title !== 'string' || !title.trim())
      fail('INVALID_INPUT', 'Title must be non-empty');
    return `# ${title.trim().slice(0, 100)}\n\n\n`;
  }
  if (typeof content !== 'string') return fail('INVALID_INPUT', 'Markdown content must be text');
  return content;
}

export function documentTitle(content: string, fallback = 'Untitled document'): string {
  if (typeof content !== 'string') fail('UNSUPPORTED_SCHEMA', 'Document content must be text');
  const title =
    content.match(/^#{1,6}\s+(.+)$/m)?.[1] || content.trim().split(/\r?\n/)[0] || fallback;
  return title.replace(/[*_`~\[\]#>]/g, '').slice(0, 100) || fallback;
}

export function nextTreeOrder(nodes: TreeOrderNode[], parentId: string | null = null): number {
  return nodes
    .filter((node) => (node.parentId || null) === (parentId || null))
    .reduce((next, node) => Math.max(next, (node.sortOrder ?? -1) + 1), 0);
}

export function documentSummary(document: ReviewDocument) {
  return {
    id: document.id,
    title: document.title ?? documentTitle(document.content, document.id),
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
    title: document.title ?? documentTitle(document.content, document.id),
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
