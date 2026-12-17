/** Typed Node-MCP adapter over the browser extension's private kernel bridge. */
import { validateReviewApiResult } from '@cospace/adapter-contract';
import type { KernelBridgeTransport } from '@cospace/transport-mcp/kernel-bridge';
import type { ReviewToolService } from '@cospace/transport-mcp/service';
import {
  parseServiceResult,
  suggestionBatchResultSchema,
  suggestionListResultSchema,
  suggestionProposalResultSchema,
} from '@cospace/transport-mcp/service-schema';

/**
 * Normalize browser-host responses into the same typed service port used by
 * the in-process DSH adapter. Review API operations reuse the authoritative
 * validators; proposal/history operations parse their local service schemas.
 */
export function createKernelBridgeReviewToolService(
  call: KernelBridgeTransport,
): ReviewToolService {
  return {
    async createDocument(input) {
      return validateReviewApiResult('createDocument', await call('createDocument', [input]));
    },
    async readDocument(docId) {
      return validateReviewApiResult('readDocument', await call('readReviewDocument', [docId]));
    },
    async readCollaboration(docId) {
      const [global, document] = await Promise.all([
        call('readInstructions', ['global']),
        call('readInstructions', ['document', docId]),
      ]);
      return validateReviewApiResult('readCollaboration', { global, document });
    },
    async getTreeSnapshot() {
      return validateReviewApiResult('getTreeSnapshot', await call('getTreeSnapshot', []));
    },
    async listSuggestions(docId, status) {
      const result = await call('listSuggestions', [docId, status]);
      return result === null ? null : parseServiceResult(suggestionListResultSchema, result);
    },
    async propose(input) {
      let result: unknown;
      if (input.commentId) {
        const { commentId, ...suggestion } = input;
        result = await call('proposeWithComment', [{ ...suggestion, commentId }]);
      } else {
        result = await call('propose', [input]);
      }
      return parseServiceResult(suggestionProposalResultSchema, result);
    },
    async proposeBatch(input) {
      return parseServiceResult(
        suggestionBatchResultSchema,
        await call('proposeBatchWithComment', [input]),
      );
    },
  };
}
