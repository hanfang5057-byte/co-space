import {
  decodeCanonicalReviewDocument,
  decodeCanonicalReviewTreeNode,
  ReviewDomainDecodeError,
} from './domain-decoder.ts';
import {
  assertReviewTreeInvariants,
  assertTreeRevision,
  ReviewDomainInvariantError,
} from './domain-invariants.ts';
import type { ReviewDocument, ReviewTree, ReviewTreeNode } from './model.ts';

function invalidDomainState(error: unknown, fallbackPath: string): never {
  if (error instanceof ReviewDomainDecodeError)
    throw new ReviewDomainInvariantError(error.path, 'Current domain data is not canonical');
  throw error instanceof ReviewDomainInvariantError
    ? error
    : new ReviewDomainInvariantError(fallbackPath);
}

/**
 * Strict pre-write validation for a current ReviewDocument.
 *
 * Unlike the read-side decoder this rejects historical aliases, missing
 * canonical fields and every domain invariant violation. It never returns a
 * rewritten value for the caller to persist.
 */
export function assertWritableReviewDocument(value: unknown): asserts value is ReviewDocument {
  try {
    decodeCanonicalReviewDocument(value);
  } catch (error: unknown) {
    invalidDomainState(error, 'document');
  }
}

/** Strict pre-write validation for one current tree-node variant. */
export function assertWritableReviewTreeNode(value: unknown): asserts value is ReviewTreeNode {
  try {
    decodeCanonicalReviewTreeNode(value);
  } catch (error: unknown) {
    invalidDomainState(error, 'node');
  }
}

/**
 * Validate only the documents and nodes loaded by this tree transaction.
 *
 * `completeDocuments: false` is used by scoped directory mutations: the node
 * set is complete, while only the documents that command can affect were read.
 */
export function assertWritableReviewTree(
  tree: Pick<ReviewTree, 'documents' | 'nodes' | 'treeRevision'>,
  { completeDocuments = true }: { completeDocuments?: boolean } = {},
): void {
  if (
    !tree ||
    typeof tree !== 'object' ||
    !Array.isArray(tree.documents) ||
    !Array.isArray(tree.nodes)
  )
    throw new ReviewDomainInvariantError('tree', 'Expected a review tree');
  assertTreeRevision(tree.treeRevision);
  for (const document of tree.documents) assertWritableReviewDocument(document);
  for (const node of tree.nodes) assertWritableReviewTreeNode(node);
  assertReviewTreeInvariants(tree, { completeDocuments });
}
