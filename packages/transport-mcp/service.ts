/**
 * Authoritative business-service port consumed by the host-neutral MCP tools.
 *
 * The port describes only the review capabilities those tools use. Hosts own
 * the implementations that connect the port to the Review Kernel (or to the
 * browser extension's private native bridge). Every method is required: a host
 * either provides a capability or does not expose this port.
 */
import type { ReviewApiRequestMap, ReviewApiResultMap } from '@cospace/adapter-contract';
import type {
  SuggestionBatchInput,
  SuggestionBatchResult,
  SuggestionInput,
  SuggestionListResult,
  SuggestionProposalResult,
  SuggestionStatus,
} from '@cospace/review-core';

type ReviewDocumentResult = ReviewApiResultMap['readDocument'];
type CollaborationResult = ReviewApiResultMap['readCollaboration'];
type TreeSnapshotResult = ReviewApiResultMap['getTreeSnapshot'];
type CreateDocumentRequest = ReviewApiRequestMap['createDocument'];
type CreateDocumentResult = ReviewApiResultMap['createDocument'];

/**
 * Typed review operations supplied to MCP tool execution.
 *
 * Inputs that have an authoritative Review API request shape reuse it.
 * Capabilities without a Review API endpoint use Review Kernel domain types
 * directly, without inventing a second wire schema.
 */
export interface ReviewToolService {
  createDocument(input: CreateDocumentRequest): Promise<CreateDocumentResult>;
  readDocument(docId: string): Promise<ReviewDocumentResult>;
  readCollaboration(docId: string): Promise<CollaborationResult>;
  getTreeSnapshot(): Promise<TreeSnapshotResult>;
  listSuggestions(
    docId: string,
    status: SuggestionStatus | 'all',
  ): Promise<SuggestionListResult | null>;
  propose(input: SuggestionInput): Promise<SuggestionProposalResult>;
  proposeBatch(input: SuggestionBatchInput): Promise<SuggestionBatchResult>;
}
