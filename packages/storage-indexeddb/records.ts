import {
  decodeReviewDocument,
  decodeReviewTreeNode,
  ReviewDomainDecodeError,
} from '@cospace/review-core';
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

/**
 * Map the browser record envelope into the shared domain shape.
 *
 * IndexedDB stores document content as `body` for compatibility with old
 * databases. That is the only conversion here; every suggestion, comment,
 * anchor and state is validated by the kernel decoder. If both spellings
 * exist they must agree, otherwise reading fails instead of choosing one.
 */
export function decodeStoredReviewDocument(value: unknown): ReviewDocument {
  if (!isRecord(value)) return decodeReviewDocument(value);
  const hasBody = Object.hasOwn(value, 'body');
  if (!hasBody) return decodeReviewDocument(value);
  if (Object.hasOwn(value, 'content') && value.content !== value.body)
    throw new ReviewDomainDecodeError('document.body', 'Conflicts with content');
  const { body, ...rest } = value;
  return decodeReviewDocument({ ...rest, content: body });
}

/**
 * Convert one raw IndexedDB row into the review model.
 *
 * Returns `null` when the row does not satisfy the current rules. Callers must
 * treat that as "unreadable", never as "deleted": a directory write that cannot
 * account for every stored row has to abort instead of dropping it.
 */
export const canonical = (value: unknown): ReviewDocument | null => {
  try {
    return decodeStoredReviewDocument(value);
  } catch (error: unknown) {
    if (error instanceof ReviewDomainDecodeError) return null;
    throw error;
  }
};

/** Convert a document into its stored row without losing the legacy fields. */
export const stored = (doc: ReviewDocument): StoredDocument => {
  const { content, version, revision, ...rest } = doc;
  return {
    ...rest,
    body: content,
    version,
    ...(revision === undefined ? {} : { revision }),
  };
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
  try {
    const folder = decodeReviewTreeNode({
      ...value,
      kind: 'folder',
      parentId: value.parentId ?? null,
      sortOrder: value.sortOrder ?? 0,
      createdAt: value.createdAt ?? '',
      updatedAt: value.updatedAt ?? '',
    });
    return folder.kind === 'folder' ? folder : null;
  } catch (error: unknown) {
    if (error instanceof ReviewDomainDecodeError) return null;
    throw error;
  }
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
