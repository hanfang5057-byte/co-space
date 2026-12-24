import { documentSummary } from '@cospace/review-core';
import {
  validateReviewApiArgs,
  validateReviewApiResult,
  type ReviewApiMethod,
  type ReviewApiRequestMap,
  type ReviewApiResultMap,
} from '@cospace/adapter-contract';
import type { ReviewKernel } from '@cospace/review-core';

/** One complete, contextually typed handler for an authoritative Review API method. */
export type ReviewApiHandler<K extends ReviewApiMethod> = (
  kernel: ReviewKernel,
  args: ReviewApiRequestMap[K],
) => ReviewApiResultMap[K] | Promise<ReviewApiResultMap[K]>;

/**
 * A missing or incompatible handler is a compile error. Handlers receive input
 * already parsed by the authoritative request schema and must return the
 * authoritative result type; the dispatcher validates that value again.
 */
export type ReviewApiHandlers = { [K in ReviewApiMethod]: ReviewApiHandler<K> };

const reviewApiHandlers: ReviewApiHandlers = {
  listSpaces: async () => [{ id: 'personal', name: 'Space' }],
  listDocuments: async (kernel) => (await kernel.listDocuments()).map(documentSummary),
  getDocumentSummaries: async (kernel) => (await kernel.listDocuments()).map(documentSummary),
  getTreeSnapshot: async (kernel) => {
    const tree = await kernel.readTree();
    return { ...tree, documents: tree.documents.map(documentSummary) };
  },
  createFolder: async (kernel, input) =>
    validateReviewApiResult(
      'createFolder',
      await kernel.createFolder({
        parentId: input.parentId ?? null,
        name: input.name,
        baseTreeRevision: input.baseTreeRevision,
        operationId: input.operationId,
      }),
    ),
  moveNode: async (kernel, input) =>
    validateReviewApiResult(
      'moveNode',
      await kernel.mutateTree({
        type: 'moveNode',
        nodeId: input.nodeId,
        parentId: input.parentId ?? null,
        beforeNodeId: input.beforeNodeId ?? null,
        baseTreeRevision: input.baseTreeRevision,
        operationId: input.operationId,
      }),
    ),
  deleteFolder: async (kernel, input) =>
    validateReviewApiResult(
      'deleteFolder',
      await kernel.mutateTree({
        type: 'deleteFolder',
        nodeId: input.nodeId,
        baseTreeRevision: input.baseTreeRevision,
        operationId: input.operationId,
      }),
    ),
  renameFolder: async (kernel, input) =>
    validateReviewApiResult(
      'renameFolder',
      await kernel.mutateTree({
        type: 'renameFolder',
        nodeId: input.nodeId,
        name: input.name,
        baseTreeRevision: input.baseTreeRevision,
        operationId: input.operationId,
      }),
    ),
  createDocument: async (kernel, input) =>
    kernel.createDocument({
      parentId: input.parentId,
      baseTreeRevision: input.baseTreeRevision,
      operationId: input.operationId,
      ...(input.title === undefined ? { content: input.content } : { title: input.title }),
    }),
  initializeFirstRunSample: async (kernel, input) =>
    validateReviewApiResult(
      'initializeFirstRunSample',
      await kernel.initializeFirstRunSample({
        baseTreeRevision: input.baseTreeRevision,
        language: input.language,
      }),
    ),
  readDocument: async (kernel, input) =>
    validateReviewApiResult('readDocument', await kernel.readReviewDocument(input.docId)),
  readCollaboration: async (kernel, input) =>
    validateReviewApiResult('readCollaboration', {
      global: await kernel.readInstructions('global'),
      document: input.docId ? await kernel.readInstructions('document', input.docId) : null,
    }),
  saveInstructions: async (kernel, input) => kernel.saveInstructions(input),
  deleteDocument: async (kernel, input) => {
    const baseTreeRevision = input.baseTreeRevision ?? (await kernel.readTree()).treeRevision;
    return validateReviewApiResult(
      'deleteDocument',
      await kernel.deleteDocument({ ...input, baseTreeRevision }),
    );
  },
  decide: async (kernel, input) => {
    const result = await kernel.decide(input);
    return validateReviewApiResult('decide', {
      ...result,
      document: await kernel.readReviewDocument(input.docId),
    });
  },
  decideBatch: async (kernel, input) => {
    const decisions = input.suggestionIds.map((suggestionId, index) => ({
      docId: input.docId,
      suggestionId,
      decision: 'accept' as const,
      operationId: `${input.operationId}:${index}`,
    }));
    const results = await kernel.decideBatch(decisions, input.revision);
    const document = await kernel.readReviewDocument(input.docId);
    if (!document)
      throw Object.assign(new Error('Document not found'), {
        code: 'DOCUMENT_NOT_FOUND',
        faultDomain: 'core',
      });
    return validateReviewApiResult('decideBatch', {
      id: input.docId,
      version: document.version,
      ...(document.revision === undefined ? {} : { revision: document.revision }),
      results,
      document,
    });
  },
  updateDocument: async (kernel, input) => kernel.updateContent(input),
  listComments: async (kernel, input) => {
    const comments = (await kernel.readReviewDocument(input.docId))?.comments ?? [];
    return validateReviewApiResult(
      'listComments',
      comments.map((comment) => ({
        ...comment,
        body: comment.body || comment.text || '',
      })),
    );
  },
  createComment: async (kernel, input) => {
    const comment = await kernel.createComment({
      ...input,
      operationId: input.operationId ?? kernel.createId(),
    });
    // The public response keeps the pre-Phase-3 derived aliases. They are
    // presentation only; the kernel returned the canonical domain object.
    return {
      ...comment,
      text: comment.body,
      processing: { ...comment.processing, suggestions: [] },
    };
  },
  deleteComment: async (kernel, input) =>
    validateReviewApiResult('deleteComment', await kernel.deleteComment(input)),
};

function handlerFor<K extends ReviewApiMethod>(method: K): ReviewApiHandler<K> {
  // The registry key and handler key are the same mapped contract method.
  return reviewApiHandlers[method] as ReviewApiHandler<K>;
}

/**
 * Execute one already-typed Review API call through the single authoritative
 * path. Both request and result are parsed from the contract registry; callers
 * cannot supply alternate schemas.
 */
export async function dispatchReviewApi<K extends ReviewApiMethod>(
  kernel: ReviewKernel,
  method: K,
  args: ReviewApiRequestMap[K],
): Promise<ReviewApiResultMap[K]> {
  const input = validateReviewApiArgs(method, args);
  const result = await handlerFor(method)(kernel, input);
  return validateReviewApiResult(method, result);
}
