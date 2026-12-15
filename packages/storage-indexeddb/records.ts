import { COMMENT_STATUSES, SUGGESTION_STATUSES } from '@cospace/review-core';
import type { FolderNode, ReviewDocument, ReviewTreeNode } from '@cospace/review-core';

/**
 * A document as it is stored: content lives in `body` so the browser keeps the
 * legacy column name, while `version` and `revision` are both persisted.
 */
export type StoredDocument = Omit<ReviewDocument, 'content'> & {
  body: string;
  content?: string;
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

const suggestionStatuses: ReadonlySet<string> = new Set(SUGGESTION_STATUSES);
const commentStatuses: ReadonlySet<string> = new Set(COMMENT_STATUSES);

const isSuggestion = (value: unknown): value is ReviewDocument['suggestions'][number] =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  typeof value.status === 'string' &&
  suggestionStatuses.has(value.status) &&
  isNonNegativeInteger(value.baseVersion) &&
  isNonNegativeInteger(value.from) &&
  isNonNegativeInteger(value.to) &&
  value.to >= value.from &&
  typeof value.expected === 'string' &&
  typeof value.replacement === 'string' &&
  isNonNegativeInteger(value.order);

const isComment = (value: unknown): value is ReviewDocument['comments'][number] =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  typeof value.status === 'string' &&
  commentStatuses.has(value.status) &&
  (value.docId === undefined || typeof value.docId === 'string') &&
  (value.body === undefined || typeof value.body === 'string') &&
  (value.text === undefined || typeof value.text === 'string') &&
  (value.quote === undefined || typeof value.quote === 'string') &&
  (value.suggestionIds === undefined ||
    (Array.isArray(value.suggestionIds) &&
      value.suggestionIds.every((id) => typeof id === 'string')));

/**
 * Convert one raw IndexedDB row into the review model.
 *
 * Returns `null` when the row does not satisfy the current rules. Callers must
 * treat that as "unreadable", never as "deleted": a directory write that cannot
 * account for every stored row has to abort instead of dropping it.
 */
export const canonical = (value: unknown): ReviewDocument | null => {
  if (!isRecord(value)) return null;
  const content = typeof value.body === 'string' ? value.body : value.content;
  const version = value.version ?? value.revision;
  const revision = value.revision ?? value.version;
  if (
    typeof value.id !== 'string' ||
    value.id.length === 0 ||
    typeof value.title !== 'string' ||
    typeof content !== 'string' ||
    !isNonNegativeInteger(version) ||
    !isNonNegativeInteger(revision) ||
    !Array.isArray(value.comments) ||
    !value.comments.every(isComment) ||
    !Array.isArray(value.suggestions) ||
    !value.suggestions.every(isSuggestion)
  )
    return null;
  if (value.parentId !== undefined && value.parentId !== null && typeof value.parentId !== 'string')
    return null;
  if (value.sortOrder !== undefined && typeof value.sortOrder !== 'number') return null;
  if (
    value.createdAt !== undefined &&
    value.createdAt !== null &&
    typeof value.createdAt !== 'string'
  )
    return null;
  if (
    value.updatedAt !== undefined &&
    value.updatedAt !== null &&
    typeof value.updatedAt !== 'string'
  )
    return null;
  return {
    id: value.id,
    title: value.title,
    content,
    version,
    revision,
    comments: value.comments,
    suggestions: value.suggestions,
    ...(typeof value.parentId === 'string' || value.parentId === null
      ? { parentId: value.parentId }
      : {}),
    ...(typeof value.sortOrder === 'number' ? { sortOrder: value.sortOrder } : {}),
    ...(typeof value.createdAt === 'string' || value.createdAt === null
      ? { createdAt: value.createdAt }
      : {}),
    ...(typeof value.updatedAt === 'string' || value.updatedAt === null
      ? { updatedAt: value.updatedAt }
      : {}),
  };
};

/** Convert a document into its stored row without losing the legacy fields. */
export const stored = (doc: ReviewDocument): StoredDocument => {
  const { content, version, ...rest } = doc;
  return { ...rest, body: content, version, revision: doc.revision ?? 0 };
};

/** Capture a document before a tree mutator can change it in place. */
export function documentWriteSnapshot(document: ReviewDocument) {
  // Keep the body as a string reference. Only the nested review data needs
  // serialization to detect in-place changes independently of the mutator.
  const { comments, suggestions, ...fields } = document;
  return { ...fields, review: JSON.stringify([comments, suggestions]) };
}

/** Compare the stored values, including the derived defaults for old rows. */
export function documentNeedsWrite(
  document: ReviewDocument,
  prior: ReturnType<typeof documentWriteSnapshot>,
): boolean {
  return (
    document.title !== prior.title ||
    document.content !== prior.content ||
    document.version !== prior.version ||
    (document.revision ?? 0) !== (prior.revision ?? 0) ||
    (document.parentId ?? null) !== (prior.parentId ?? null) ||
    (document.sortOrder ?? 0) !== (prior.sortOrder ?? 0) ||
    document.createdAt !== prior.createdAt ||
    document.updatedAt !== prior.updatedAt ||
    JSON.stringify([document.comments, document.suggestions]) !== prior.review
  );
}

/** Normalize a stored folder row, or `null` when its shape is unusable. */
export const canonicalFolder = (value: unknown): FolderNode | null => {
  if (!isRecord(value)) return null;
  if (
    typeof value.id !== 'string' ||
    value.id.length === 0 ||
    typeof value.name !== 'string' ||
    (value.parentId !== undefined && value.parentId !== null && typeof value.parentId !== 'string')
  )
    return null;
  if (value.sortOrder !== undefined && typeof value.sortOrder !== 'number') return null;
  return {
    id: value.id,
    kind: 'folder',
    name: value.name,
    parentId: typeof value.parentId === 'string' ? value.parentId : null,
    sortOrder: typeof value.sortOrder === 'number' ? value.sortOrder : 0,
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : '',
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',
  };
};

/** Build the derived tree nodes from validated documents and folders. */
export const treeNodes = (documents: ReviewDocument[], folders: FolderNode[]): ReviewTreeNode[] =>
  [
    ...folders.map((item) => ({
      ...item,
      kind: 'folder' as const,
      parentId: item.parentId || null,
      sortOrder: item.sortOrder || 0,
    })),
    ...documents.map((item) => ({
      id: `document:${item.id}`,
      kind: 'document' as const,
      documentId: item.id,
      parentId: item.parentId || null,
      sortOrder: item.sortOrder || 0,
      createdAt: item.createdAt || '',
      updatedAt: item.updatedAt || item.createdAt || '',
    })),
  ].sort(
    (a, b) =>
      (a.parentId || '').localeCompare(b.parentId || '') ||
      a.sortOrder - b.sortOrder ||
      a.id.localeCompare(b.id),
  );
