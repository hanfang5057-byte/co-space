import {
  decodeReviewDocument,
  decodeReviewTreeNode,
  ReviewDomainDecodeError,
} from '@cospace/review-core';
import type { ReviewDocument, ReviewTreeNode } from '@cospace/review-core';
import type { KernelState } from './kernel-state.ts';

/** Structural helpers; domain validation lives in @cospace/review-core. */
export const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
export const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/**
 * Decode the aggregate saved by older SQLite releases.
 *
 * This function owns the outer storage envelope only: format version, the
 * three collections and the instruction map. Every document and node is
 * parsed by the shared kernel decoder before the returned value is trusted.
 */
export function decodeKernelState(value: unknown): KernelState {
  if (!isRecord(value))
    throw new ReviewDomainDecodeError('state', 'Expected a review kernel state');
  if (value.storageVersion !== 1)
    throw new ReviewDomainDecodeError('state.storageVersion', 'Unsupported review storage format');
  if (!Array.isArray(value.documents))
    throw new ReviewDomainDecodeError('state.documents', 'Expected an array');
  if (!Array.isArray(value.nodes))
    throw new ReviewDomainDecodeError('state.nodes', 'Expected an array');
  if (!isNonNegativeInteger(value.treeRevision))
    throw new ReviewDomainDecodeError('state.treeRevision', 'Expected a non-negative integer');
  if (!isRecord(value.instructions))
    throw new ReviewDomainDecodeError('state.instructions', 'Expected a map');
  return {
    storageVersion: 1,
    documents: value.documents.map((item, index) =>
      decodeReviewDocument(item, `state.documents[${index}]`),
    ),
    nodes: value.nodes.map((item, index) => decodeReviewTreeNode(item, `state.nodes[${index}]`)),
    treeRevision: value.treeRevision,
    instructions: value.instructions,
  };
}

/** Parse persisted JSON and run the owning shared decoder on its value. */
export function readPayload<T>(payload: unknown, decode: (value: unknown) => T): T {
  if (typeof payload !== 'string')
    throw new ReviewDomainDecodeError('payload', 'Stored review data is invalid');
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    throw new ReviewDomainDecodeError('payload', 'Stored review data is invalid');
  }
  return decode(parsed);
}

export { decodeReviewDocument, decodeReviewTreeNode };
export type { ReviewDocument, ReviewTreeNode };
