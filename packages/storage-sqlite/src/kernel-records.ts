import { COMMENT_STATUSES, SUGGESTION_STATUSES } from '@cospace/review-core';
import type { ReviewDocument, ReviewTreeNode } from '@cospace/review-core';
import type { KernelState } from './kernel-state.ts';

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
const suggestionStatuses: ReadonlySet<string> = new Set(SUGGESTION_STATUSES);
const commentStatuses: ReadonlySet<string> = new Set(COMMENT_STATUSES);
export const isPersistedDocument = (value: unknown): value is ReviewDocument => {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    typeof value.title !== 'string' ||
    typeof value.content !== 'string' ||
    !isNonNegativeInteger(value.version) ||
    (value.revision !== undefined && !isNonNegativeInteger(value.revision)) ||
    !Array.isArray(value.suggestions) ||
    !Array.isArray(value.comments)
  )
    return false;
  return (
    value.suggestions.every(
      (item) =>
        isRecord(item) &&
        typeof item.id === 'string' &&
        typeof item.status === 'string' &&
        suggestionStatuses.has(item.status) &&
        isNonNegativeInteger(item.baseVersion) &&
        isNonNegativeInteger(item.from) &&
        isNonNegativeInteger(item.to) &&
        item.to >= item.from &&
        typeof item.expected === 'string' &&
        typeof item.replacement === 'string' &&
        isNonNegativeInteger(item.order),
    ) &&
    value.comments.every(
      (item) =>
        isRecord(item) &&
        typeof item.id === 'string' &&
        typeof item.status === 'string' &&
        commentStatuses.has(item.status),
    )
  );
};
export const isTreeNode = (value: unknown): value is ReviewTreeNode =>
  (isRecord(value) &&
    typeof value.id === 'string' &&
    value.kind === 'folder' &&
    (typeof value.parentId === 'string' || value.parentId === null) &&
    typeof value.name === 'string' &&
    typeof value.sortOrder === 'number' &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string') ||
  (isRecord(value) &&
    typeof value.id === 'string' &&
    value.kind === 'document' &&
    typeof value.documentId === 'string' &&
    (typeof value.parentId === 'string' || value.parentId === null) &&
    typeof value.sortOrder === 'number' &&
    typeof value.createdAt === 'string' &&
    typeof value.updatedAt === 'string');
export const isKernelState = (value: unknown): value is KernelState =>
  isRecord(value) &&
  value.storageVersion === 1 &&
  Array.isArray(value.documents) &&
  value.documents.every(isPersistedDocument) &&
  Array.isArray(value.nodes) &&
  value.nodes.every(isTreeNode) &&
  isNonNegativeInteger(value.treeRevision) &&
  isRecord(value.instructions);

/** Parse persisted JSON and reject invalid row shapes before use. */
export function readPayload<T>(payload: unknown, validate: (value: unknown) => value is T): T {
  if (typeof payload === 'string') {
    try {
      const value: unknown = JSON.parse(payload);
      if (validate(value)) return value;
    } catch {
      // Report the same safe error for malformed JSON and invalid record shapes.
    }
  }
  throw Object.assign(new Error('Stored review data is invalid'), {
    code: 'UNSUPPORTED_SCHEMA',
    faultDomain: 'core',
  });
}
