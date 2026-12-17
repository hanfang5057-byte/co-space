import type {
  CommentSendState,
  ReviewComment,
  ReviewDocument,
  ReviewTree,
  ReviewTreeNode,
} from './model.ts';

/** One failed Review Kernel domain invariant, with a content-free source path. */
export interface ReviewDomainInvariantViolation {
  path: string;
  message: string;
}

/**
 * Raised when an already-decoded current domain object violates an invariant.
 *
 * This is distinct from `ReviewDomainDecodeError` (`UNSUPPORTED_SCHEMA`):
 * historical input is parsed by the decoder, while current write validation
 * refuses to normalize invalid application state into something else.
 */
export class ReviewDomainInvariantError extends Error {
  readonly code = 'INVALID_DOMAIN_STATE' as const;
  readonly faultDomain = 'core' as const;
  readonly path: string;

  constructor(path: string, message = 'Review domain invariants are not satisfied') {
    super(`${message} (${path})`);
    this.name = 'ReviewDomainInvariantError';
    this.path = path;
  }
}

function treeRevisionViolation(value: unknown): ReviewDomainInvariantViolation | undefined {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)
    return {
      path: 'treeRevision',
      message: 'Expected a non-negative safe integer tree revision',
    };
  return undefined;
}

/** Assert the persisted directory revision still fits the safe integer range. */
export function assertTreeRevision(value: unknown): asserts value is number {
  const violation = treeRevisionViolation(value);
  if (violation) throw new ReviewDomainInvariantError(violation.path, violation.message);
}

type CommentState = Pick<ReviewComment, 'id' | 'status' | 'processing' | 'send'>;

/**
 * Shared comment-state rules, used by the decoder, state transitions and the
 * pre-write validator. Delivery and agent processing are independent facts:
 * - a processed comment may retain a sent, failed, unknown, or absent send;
 * - an active send cannot coexist with a processed comment;
 * - an unprocessed comment's lifecycle mirrors its delivery result;
 * - the lifecycle and processing summaries agree on the processed bit;
 * - `needs_clarification` is owned by processing and does not overwrite the
 *   delivery lifecycle.
 */
export function commentStateInvariantViolations(
  comment: CommentState,
  path = 'comment',
): ReviewDomainInvariantViolation[] {
  const violations: ReviewDomainInvariantViolation[] = [];
  const send: CommentSendState | undefined = comment.send;
  if (send) {
    if (comment.status === 'processed') {
      if (send.status === 'sending')
        violations.push({
          path: `${path}.send`,
          message: 'A processed comment cannot have an active send',
        });
    } else if (comment.status !== send.status) {
      violations.push({
        path: `${path}.send`,
        message: 'Delivery state conflicts with the comment lifecycle',
      });
    }
  } else if (comment.status !== 'pending' && comment.status !== 'processed') {
    violations.push({
      path: `${path}.send`,
      message: 'A delivery lifecycle requires its send state',
    });
  }

  const processing = comment.processing;
  if ((comment.status === 'processed') !== (processing.status === 'processed'))
    violations.push({
      path: `${path}.processing`,
      message: 'Processing state conflicts with the comment lifecycle',
    });
  return violations;
}

const sendStatesEqual = (left: CommentSendState | undefined, right: CommentSendState | undefined) =>
  JSON.stringify(left) === JSON.stringify(right);

/**
 * Validate relations that only make sense with the full document context.
 *
 * `send.commentIds` is a historical recipient snapshot, not a live foreign key:
 * only the owning comment must still be in that snapshot while it exists.
 * Recipients may have been deleted after a completed send. The snapshot itself
 * is never truncated to make a document readable again.
 */
export function reviewDocumentInvariantViolations(
  document: ReviewDocument,
): ReviewDomainInvariantViolation[] {
  const violations: ReviewDomainInvariantViolation[] = [];
  const suggestionIds = new Set(document.suggestions.map((item) => item.id));
  if (suggestionIds.size !== document.suggestions.length)
    violations.push({ path: 'suggestions', message: 'Duplicate suggestion IDs' });
  const commentIds = new Set(document.comments.map((item) => item.id));
  if (commentIds.size !== document.comments.length)
    violations.push({ path: 'comments', message: 'Duplicate comment IDs' });

  for (const [index, comment] of document.comments.entries()) {
    const path = `comments[${index}]`;
    if (comment.docId !== document.id)
      violations.push({ path: `${path}.docId`, message: 'Belongs to another document' });
    for (const suggestionId of comment.processing.suggestionIds)
      if (!suggestionIds.has(suggestionId))
        violations.push({
          path: `${path}.processing.suggestionIds`,
          message: 'Unknown suggestion reference',
        });
    violations.push(...commentStateInvariantViolations(comment, path));
  }

  const sendOperations = new Map<string, CommentSendState>();
  for (const comment of document.comments) {
    if (!comment.send) continue;
    const prior = sendOperations.get(comment.send.operationId);
    if (prior && !sendStatesEqual(prior, comment.send))
      violations.push({
        path: 'comments',
        message: 'Conflicting send state for one operation',
      });
    else if (!prior) sendOperations.set(comment.send.operationId, comment.send);
  }
  return violations;
}

/**
 * Validate the directory invariants that are independent of partial document
 * scopes. When all documents were read, every document node must have its
 * current document record; scoped directory transactions set `completeDocuments`
 * to false and validate only the nodes and loaded documents they touched.
 */
export function reviewTreeInvariantViolations(
  tree: Pick<ReviewTree, 'documents' | 'nodes'> & { treeRevision?: unknown },
  { completeDocuments = true }: { completeDocuments?: boolean } = {},
): ReviewDomainInvariantViolation[] {
  const violations: ReviewDomainInvariantViolation[] = [];
  if (tree.treeRevision !== undefined) {
    const revisionViolation = treeRevisionViolation(tree.treeRevision);
    if (revisionViolation) violations.push(revisionViolation);
  }
  const nodes = new Map<string, ReviewTreeNode>();
  const documentNodes = new Map<string, ReviewTreeNode>();
  for (const node of tree.nodes) {
    if (nodes.has(node.id)) violations.push({ path: 'nodes', message: 'Duplicate tree node IDs' });
    else nodes.set(node.id, node);
    if (node.kind !== 'document') continue;
    if (documentNodes.has(node.documentId))
      violations.push({ path: 'nodes', message: 'Duplicate document tree nodes' });
    else documentNodes.set(node.documentId, node);
  }
  const documentIds = new Set(tree.documents.map((item) => item.id));
  if (documentIds.size !== tree.documents.length)
    violations.push({ path: 'documents', message: 'Duplicate document IDs' });

  const folderNodes = tree.nodes.filter((node) => node.kind === 'folder');
  const folders = new Map(folderNodes.map((node) => [node.id, node]));
  for (const node of tree.nodes) {
    if (node.parentId !== null && !folders.has(node.parentId))
      violations.push({
        path: `nodes.${node.id}.parentId`,
        message: 'Parent folder was not found',
      });
  }
  const settled = new Set<string>();
  for (const folder of folderNodes) {
    if (settled.has(folder.id)) continue;
    const path = new Set<string>();
    let current: ReviewTreeNode | undefined = folder;
    while (current && current.kind === 'folder') {
      if (path.has(current.id)) {
        violations.push({
          path: `nodes.${folder.id}.parentId`,
          message: 'Folder hierarchy contains a cycle',
        });
        break;
      }
      path.add(current.id);
      current = current.parentId === null ? undefined : folders.get(current.parentId);
    }
    for (const id of path) settled.add(id);
  }

  for (const document of tree.documents) {
    const node = documentNodes.get(document.id);
    if (!node) {
      violations.push({
        path: `documents.${document.id}`,
        message: 'Document has no tree node',
      });
      continue;
    }
    if (
      node.parentId !== (document.parentId ?? null) ||
      node.sortOrder !== (document.sortOrder ?? 0)
    )
      violations.push({
        path: `documents.${document.id}`,
        message: 'Document placement disagrees with its tree node',
      });
  }
  if (completeDocuments) {
    for (const documentId of documentNodes.keys())
      if (!documentIds.has(documentId))
        violations.push({
          path: `nodes.document:${documentId}`,
          message: 'Document node has no document record',
        });
  }
  return violations;
}

/** Assert the comment-level rules used by transitions before persistence. */
export function assertCommentStateInvariants(comment: CommentState, path = 'comment'): void {
  const violation = commentStateInvariantViolations(comment, path)[0];
  if (violation) throw new ReviewDomainInvariantError(violation.path, violation.message);
}

/** Assert document-level invariants; this does not perform historical parsing. */
export function assertReviewDocumentInvariants(document: ReviewDocument): void {
  const violation = reviewDocumentInvariantViolations(document)[0];
  if (violation) throw new ReviewDomainInvariantError(violation.path, violation.message);
}

/** Assert directory invariants without widening the write scope to all documents. */
export function assertReviewTreeInvariants(
  tree: Pick<ReviewTree, 'documents' | 'nodes'>,
  options: { completeDocuments?: boolean } = {},
): void {
  const violation = reviewTreeInvariantViolations(tree, options)[0];
  if (violation) throw new ReviewDomainInvariantError(violation.path, violation.message);
}
