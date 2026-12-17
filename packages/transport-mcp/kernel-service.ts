/** In-process adapter from the Review Kernel to the MCP tool service port. */
import { validateReviewApiResult } from '@cospace/adapter-contract';
import {
  documentSummary,
  type ReviewKernel,
  type ReviewStorage,
  type SuggestionBatchResult,
  type SuggestionListResult,
  type SuggestionProposalResult,
} from '@cospace/review-core';
import type { ReviewToolService } from './service.ts';

/**
 * Bind the host-neutral MCP port to one opened Review Kernel.
 *
 * Review API operations are normalized to their authoritative result shapes.
 * Proposal and history operations reuse Review Kernel domain inputs/results.
 * This adapter contains no business rules of its own.
 */
export function createKernelReviewToolService<TStorage extends ReviewStorage>(
  kernel: ReviewKernel<TStorage>,
): ReviewToolService {
  return {
    async createDocument(input) {
      return validateReviewApiResult('createDocument', await kernel.createDocument(input));
    },
    async readDocument(docId) {
      return validateReviewApiResult('readDocument', await kernel.readReviewDocument(docId));
    },
    async readCollaboration(docId) {
      const [global, document] = await Promise.all([
        kernel.readInstructions('global'),
        kernel.readInstructions('document', docId),
      ]);
      return validateReviewApiResult('readCollaboration', { global, document });
    },
    async getTreeSnapshot() {
      const tree = await kernel.readTree();
      return validateReviewApiResult('getTreeSnapshot', {
        ...tree,
        documents: tree.documents.map(documentSummary),
      });
    },
    async listSuggestions(docId, status): Promise<SuggestionListResult | null> {
      const result = await kernel.listSuggestions(docId, status);
      if (!result) return null;
      return { id: result.id, version: result.version, suggestions: result.suggestions };
    },
    async propose(input): Promise<SuggestionProposalResult> {
      if (input.commentId) {
        const { commentId, ...suggestion } = input;
        return kernel.proposeWithComment({ ...suggestion, commentId });
      }
      return kernel.propose(input);
    },
    async proposeBatch(input): Promise<SuggestionBatchResult> {
      return kernel.proposeBatchWithComment(input);
    },
  };
}
