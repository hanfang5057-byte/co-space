import { resolveCommentAnchor } from './comments.ts';
import { canEditDocument } from './suggestions.ts';
import type { ReviewDocument, TreeOrderNode, Suggestion } from './model.ts';

const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code, faultDomain: 'core' });
};

/** One title length rule for creation, display and renaming. */
export const MAX_DOCUMENT_TITLE_LENGTH = 100;

/** Validate a user supplied document title without silently shortening it. */
export function validateDocumentTitle(title: unknown): string {
  if (typeof title !== 'string') return fail('INVALID_INPUT', 'Title must be text');
  const value = title.trim();
  if (!value) fail('INVALID_INPUT', 'Title must be non-empty');
  if ([...value].length > MAX_DOCUMENT_TITLE_LENGTH)
    fail('TITLE_TOO_LONG', `Title must be ${MAX_DOCUMENT_TITLE_LENGTH} characters or fewer`);
  return value;
}

export interface DocumentTitleRange {
  /** UTF-16 offset of the `#` that starts the explicit document title. */
  from: number;
  /** UTF-16 offset just past the title line (before its newline). */
  to: number;
  title: string;
}

/**
 * Locate an explicit document title: the first non-empty line, when it is an
 * ATX level-one heading. A later heading, a section heading, or text inside a
 * fenced code block is document body, not the title.
 */
export function findDocumentTitle(content: string): DocumentTitleRange | null {
  if (typeof content !== 'string') fail('UNSUPPORTED_SCHEMA', 'Document content must be text');
  let index = content.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (index < content.length) {
    const newline = content.indexOf('\n', index);
    const lineEnd = newline === -1 ? content.length : newline;
    const raw = content.slice(index, lineEnd);
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() !== '') {
      const match = /^ {0,3}(#)[ \t]+(.+)$/.exec(line);
      if (!match) return null;
      const title = match[2]!.replace(/[ \t]+#+[ \t]*$/, '').trim();
      if (!title) return null;
      return {
        from: index + line.indexOf('#'),
        to: index + line.length,
        title,
      };
    }
    if (newline === -1) break;
    index = newline + 1;
  }
  return null;
}

/**
 * Rename a document by changing only its explicit leading title. When the
 * document has no explicit title, a new title is added above the unchanged
 * content; section headings and examples inside code are never rewritten.
 */
export function renameDocumentTitle(content: string, title: unknown): string {
  if (typeof content !== 'string') fail('UNSUPPORTED_SCHEMA', 'Document content must be text');
  const value = validateDocumentTitle(title);
  const range = findDocumentTitle(content);
  if (range) return content.slice(0, range.from) + `# ${value}` + content.slice(range.to);
  if (content.charCodeAt(0) === 0xfeff) return `\uFEFF# ${value}\n\n${content.slice(1)}`;
  return `# ${value}\n\n${content}`;
}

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
    return `# ${value}\n\n\n`;
  }
  if (typeof content !== 'string') return fail('INVALID_INPUT', 'Markdown content must be text');
  return content;
}

export function documentTitle(content: string, fallback = 'Untitled document'): string {
  if (typeof content !== 'string') fail('UNSUPPORTED_SCHEMA', 'Document content must be text');
  const explicit = findDocumentTitle(content)?.title;
  const title =
    explicit ||
    content.match(/^#{1,6}\s+(.+)$/m)?.[1] ||
    content.trim().split(/\r?\n/)[0] ||
    fallback;
  const clean = title.replace(/[*_`~\[\]#>]/g, '');
  return [...clean].slice(0, MAX_DOCUMENT_TITLE_LENGTH).join('') || fallback;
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
