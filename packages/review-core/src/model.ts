/** Persisted states available to suggestion workflows and storage adapters. */
import type { ImageAssetStorage } from './assets.ts';
export const SUGGESTION_STATUSES = ['pending', 'accepted', 'rejected', 'conflicted'] as const;
/**
 * Persisted review lifecycle shown to users and stored for compatibility.
 *
 * This is a summary dimension, not the owner of delivery or agent processing:
 * `CommentSendState.status` owns delivery and `CommentProcessingState.status`
 * owns processing. The shared decoder enforces the legal combinations.
 */
export const COMMENT_STATUSES = [
  'pending',
  'sending',
  'sent',
  'failed',
  'unknown',
  'processed',
] as const;
/** Persisted outcomes for agent processing of comments. */
export const COMMENT_PROCESSING_STATUSES = ['pending', 'processed', 'needs_clarification'] as const;
/** Delivery states owned by one comment send operation. */
export const COMMENT_SEND_STATUSES = ['sending', 'sent', 'failed', 'unknown'] as const;

export type SuggestionStatus = (typeof SUGGESTION_STATUSES)[number];
export type CommentStatus = (typeof COMMENT_STATUSES)[number];
export type CommentProcessingStatus = (typeof COMMENT_PROCESSING_STATUSES)[number];
export type CommentSendStatus = (typeof COMMENT_SEND_STATUSES)[number];

export interface Suggestion {
  id: string;
  status: SuggestionStatus;
  baseVersion: number;
  from: number;
  to: number;
  expected: string;
  replacement: string;
  order: number;
  before?: string;
  after?: string;
  author?: string;
  explanation?: string;
  createdAt?: string | null;
}

export interface CommentAnchor {
  from: number;
  to: number;
  version: number;
}

/**
 * Immutable text snapshot carried by a send operation.
 *
 * A retry must send exactly what the user originally chose, even if the
 * document changes afterwards. This is deliberately not another ReviewComment:
 * its anchor and stale flag describe the send attempt, not the comment's
 * current position.
 */
export interface CommentSendSummary {
  id: string;
  docId: string;
  quote: string;
  body: string;
  anchor: CommentAnchor;
  stale: boolean;
}

interface CommentSendStateBase {
  operationId: string;
  commentIds: string[];
  comments: CommentSendSummary[];
}

/**
 * Persisted delivery state.
 *
 * - `sending` and `sent` always belong to a concrete host session;
 * - `failed` may have no host error because the operation can fail before the
 *   host supplies one;
 * - `unknown` is the recovery state and may have lost its session information,
 *   but never its operation ID.
 */
export type CommentSendState =
  | (CommentSendStateBase & {
      status: 'sending';
      sessionId: string;
      error: null;
    })
  | (CommentSendStateBase & {
      status: 'sent';
      sessionId: string;
      error: null;
    })
  | (CommentSendStateBase & {
      status: 'failed';
      sessionId: string;
      error: string | null;
    })
  | (CommentSendStateBase & {
      status: 'unknown';
      sessionId: string | null;
      error: string | null;
    });

interface CommentProcessingStateBase {
  /** Suggestions are authoritative in ReviewDocument.suggestions, not here. */
  suggestionIds: string[];
  reason: string | null;
  operationId: string | null;
  updatedAt: string | null;
}

/**
 * Agent-processing state, independent of delivery.
 *
 * A pending comment has no linked suggestions. A processed comment has at
 * least one; `needs_clarification` may legitimately have none. Legacy rows
 * may carry an operation ID or timestamp on any variant.
 */
export type CommentProcessingState =
  | (CommentProcessingStateBase & {
      status: 'pending';
      suggestionIds: [];
    })
  | (CommentProcessingStateBase & {
      status: 'processed';
      suggestionIds: [string, ...string[]];
    })
  | (CommentProcessingStateBase & {
      status: 'needs_clarification';
    });

/**
 * One review comment as owned by the kernel.
 *
 * The text, anchor and context are stored once. Historical spellings (`text`,
 * flat anchor fields, snake_case context, top-level suggestion IDs and
 * `requestId`) are decoded at the persistence/API boundary and never belong
 * to this type.
 */
export interface ReviewComment {
  id: string;
  docId: string;
  quote: string;
  body: string;
  status: CommentStatus;
  anchor: CommentAnchor;
  contextBefore: string;
  contextAfter: string;
  processing: CommentProcessingState;
  send?: CommentSendState;
  createdAt: string | null;
}

export interface ReviewDocument {
  id: string;
  title: string;
  content: string;
  version: number;
  revision?: number;
  suggestions: Suggestion[];
  comments: ReviewComment[];
  parentId?: string | null;
  sortOrder?: number;
  createdAt?: string | null;
  updatedAt?: string | null;
}

/** Minimal mutable document state accepted by pure suggestion rules and tests. */
export type SuggestionDocumentState = Pick<
  ReviewDocument,
  'id' | 'content' | 'version' | 'suggestions'
> &
  Partial<Pick<ReviewDocument, 'title'>> & {
    /** Editing and proposal rules only need each comment's lifecycle state. */
    comments?: Array<Pick<ReviewComment, 'status'>>;
  };
export type CommentDocumentState = Pick<ReviewDocument, 'id' | 'content' | 'version'> & {
  comments: ReviewComment[];
} & Partial<Pick<ReviewDocument, 'suggestions' | 'title'>>;

export interface FolderNode {
  id: string;
  kind: 'folder';
  parentId: string | null;
  name: string;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}
export interface DocumentNode {
  id: string;
  kind: 'document';
  documentId: string;
  parentId: string | null;
  sortOrder: number;
  createdAt: string;
  updatedAt: string;
}
export type ReviewTreeNode = FolderNode | DocumentNode;

export interface ReviewTree {
  documents: ReviewDocument[];
  nodes: ReviewTreeNode[];
  treeRevision: number;
  instructions?: Record<string, unknown>;
}
export type TreeOrderNode = Pick<ReviewTreeNode, 'parentId' | 'sortOrder'>;

export interface SuggestionInput {
  docId: string;
  baseVersion: number;
  from: number;
  to: number;
  expected: string;
  replacement: string;
  operationId: string;
  author?: string;
  explanation?: string;
  commentId?: string;
}
export interface SuggestionBatchInput {
  docId: string;
  baseVersion: number;
  suggestions: Array<Omit<SuggestionInput, 'docId' | 'baseVersion'>>;
  commentId?: string;
}

/** Result of submitting one suggestion through an MCP tool. */
export interface SuggestionProposalResult {
  docId: string;
  id: string;
  version: number;
  revision?: number;
  suggestion: Suggestion;
}

/** One independently submitted item in an atomic suggestion batch. */
export interface SuggestionBatchItemResult {
  index: number;
  operationId: string;
  success: true;
  suggestion: Suggestion;
}

/** Result of submitting a suggestion batch through an MCP tool. */
export interface SuggestionBatchResult {
  docId: string;
  baseVersion: number;
  revision?: number;
  results: SuggestionBatchItemResult[];
}

/** Complete suggestion history returned to an MCP caller. */
export interface SuggestionListResult {
  id: string;
  version: number;
  suggestions: Suggestion[];
}
export interface DecisionInput {
  docId: string;
  suggestionId: string;
  decision: 'accept' | 'reject';
  revision?: number;
  operationId: string;
}
export interface CommentInput {
  docId: string;
  quote: string;
  body: string;
  anchor: CommentAnchor;
  revision?: number;
  operationId: string;
}
export interface TreeRevisionInput {
  baseTreeRevision: number;
  operationId: string;
}
export interface TreeMutationInput extends TreeRevisionInput {
  type: 'moveNode' | 'deleteFolder' | 'renameFolder';
  nodeId: string;
  parentId?: string | null;
  beforeNodeId?: string | null;
  name?: string;
}
export interface CreateDocumentInput extends Omit<TreeRevisionInput, 'baseTreeRevision'> {
  baseTreeRevision?: number;
  title?: string;
  content?: string;
  parentId?: string | null;
}
export interface CreateFolderInput extends TreeRevisionInput {
  name: string;
  parentId?: string | null;
}
export interface SaveInstructionsInput {
  scope: 'global' | 'document';
  docId?: string;
  content: string;
  baseVersion: number;
  operationId: string;
}
export interface SendInput {
  docId: string;
  commentId?: string;
  commentIds: string[];
  operationId: string;
  sessionId: string;
  requestId?: string;
}

/**
 * The part of a tree a mutator may read or change.
 *
 * Directory commands need the folder graph and the placements of the affected
 * children, but not the body of every document. A storage backend may use this
 * hint to read only the documents a transaction can touch; without it, the
 * backend must load the complete tree so older callers keep their semantics.
 */
export interface TreeTransactionScope {
  /** Documents the mutator needs even when their parent is not selected. */
  documentIds?: readonly string[];
  /** Parent folders whose child document placements the mutator needs. */
  parents?: readonly (string | null)[];
}

/**
 * Persistence port shared by the SQLite and IndexedDB backends.
 *
 * Contract v2 (`storage-contract.ts`) also fixes behaviour that used to differ
 * between backends:
 * - `transactTree` must refuse to run when a stored row cannot be parsed, so a
 *   directory write can never drop a row it failed to understand;
 * - deleting a document removes its document-scoped instructions in the same
 *   commit;
 * - `transactInstructions` rejects a document scope whose document is gone;
 * - an omitted revision means "no precondition";
 * - transaction results are JSON-serializable; `undefined` is stored as `null`.
 */
export interface ReviewStorage {
  /** Local image bytes are optional for text-only test doubles. */
  assets?: ImageAssetStorage;
  readDocument(
    id: string,
  ): ReviewDocument | null | undefined | Promise<ReviewDocument | null | undefined>;
  listDocuments(): ReviewDocument[] | Promise<ReviewDocument[]>;
  readTree(): ReviewTree | Promise<ReviewTree>;
  readInstructions(
    scope: 'global' | 'document',
    docId?: string,
  ): unknown | null | Promise<unknown | null>;
  transactDocument<T>(
    docId: string,
    revision: number | undefined,
    operationId: string | undefined,
    request: unknown,
    mutate: (document: ReviewDocument) => T,
    outcome?: { replayed: boolean },
  ): T | Promise<T>;
  /**
   * Replace the tree, removing document instructions and expiring identifiable
   * document operations in the same commit. The revision is an optional precondition.
   */
  transactTree<T>(
    baseTreeRevision: number | undefined,
    operationId: string,
    request: unknown,
    mutate: (tree: ReviewTree) => T,
    scope?: TreeTransactionScope,
  ): T | Promise<T>;
  /** Save collaboration instructions; document scope requires a live document. */
  transactInstructions<T>(
    input: SaveInstructionsInput,
    request: unknown,
    mutate: (currentVersion: number) => T,
  ): T | Promise<T>;
}
