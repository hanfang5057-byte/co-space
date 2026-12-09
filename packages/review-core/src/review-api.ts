import { documentSummary } from './documents.ts';
import type { ReviewApiMethod, ReviewApiRequestMap } from '../../adapter-contract/src/index.ts';
import { ReviewKernel } from './kernel.ts';

/** Dispatch the shared review page contract into the host and storage neutral kernel. */
export async function dispatchReviewApi(
  kernel: ReviewKernel,
  method: ReviewApiMethod,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  const requestArgs = <K extends ReviewApiMethod>(_method: K): ReviewApiRequestMap[K] =>
    args as unknown as ReviewApiRequestMap[K];
  switch (method) {
    case 'listSpaces':
      return [{ id: 'personal', name: 'Space' }];
    case 'listDocuments':
    case 'getDocumentSummaries':
      return (await kernel.listDocuments()).map(documentSummary);
    case 'getTreeSnapshot': {
      const tree = await kernel.readTree();
      return { ...tree, documents: tree.documents.map(documentSummary) };
    }
    case 'createFolder': {
      const input = requestArgs('createFolder');
      return kernel.createFolder({
        parentId: input.parentId ?? null,
        name: input.name,
        baseTreeRevision: input.baseTreeRevision,
        operationId: input.operationId,
      });
    }
    case 'moveNode': {
      const input = requestArgs('moveNode');
      return kernel.mutateTree({
        type: 'moveNode',
        nodeId: input.nodeId,
        parentId: input.parentId ?? null,
        beforeNodeId: input.beforeNodeId ?? null,
        baseTreeRevision: input.baseTreeRevision,
        operationId: input.operationId,
      });
    }
    case 'deleteFolder': {
      const input = requestArgs('deleteFolder');
      return kernel.mutateTree({
        type: 'deleteFolder',
        nodeId: input.nodeId,
        baseTreeRevision: input.baseTreeRevision,
        operationId: input.operationId,
      });
    }
    case 'renameFolder': {
      const input = requestArgs('renameFolder');
      return kernel.mutateTree({
        type: 'renameFolder',
        nodeId: input.nodeId,
        name: input.name,
        baseTreeRevision: input.baseTreeRevision,
        operationId: input.operationId,
      });
    }
    case 'createDocument': {
      const input = requestArgs('createDocument');
      return kernel.createDocument({
        ...input,
        ...(input.title === undefined && input.content === undefined
          ? { title: 'Untitled document' }
          : {}),
      });
    }
    case 'readDocument':
      return kernel.readReviewDocument(requestArgs('readDocument').docId);
    case 'readCollaboration': {
      const input = requestArgs('readCollaboration');
      return {
        global: await kernel.readInstructions('global'),
        document: input.docId ? await kernel.readInstructions('document', input.docId) : null,
      };
    }
    case 'saveInstructions':
      return kernel.saveInstructions(requestArgs('saveInstructions'));
    case 'deleteDocument': {
      const input = requestArgs('deleteDocument');
      const baseTreeRevision = input.baseTreeRevision ?? (await kernel.readTree()).treeRevision;
      return kernel.deleteDocument({ ...input, baseTreeRevision });
    }
    case 'decide': {
      const input = requestArgs('decide');
      const result = await kernel.decide(input);
      return { ...result, document: await kernel.readReviewDocument(input.docId) };
    }
    case 'updateDocument':
      return kernel.updateContent(requestArgs('updateDocument'));
    case 'listComments':
      return (await kernel.readReviewDocument(requestArgs('listComments').docId))?.comments || [];
    case 'createComment': {
      const input = requestArgs('createComment');
      return kernel.createComment({
        ...input,
        operationId: input.operationId ?? kernel.createId(),
      });
    }
    case 'deleteComment':
      return kernel.deleteComment(requestArgs('deleteComment'));
    default:
      throw Object.assign(new Error('Unsupported Review API method'), {
        code: 'METHOD_NOT_FOUND',
        faultDomain: 'edge',
      });
  }
}

/** Invoke an Agent kernel operation without reshaping its positional arguments. */
export function dispatchAgentKernelCall(
  kernel: ReviewKernel,
  method: string,
  args: unknown[],
): unknown {
  if (
    ![
      'createDocument',
      'readReviewDocument',
      'readInstructions',
      'getTreeSnapshot',
      'listSuggestions',
      'propose',
      'proposeWithComment',
      'proposeBatchWithComment',
      'readDocument',
    ].includes(method)
  ) {
    throw Object.assign(new Error('Unsupported Agent kernel operation'), {
      code: 'METHOD_NOT_FOUND',
      faultDomain: 'edge',
    });
  }
  const target =
    method === 'readDocument'
      ? 'readReviewDocument'
      : method === 'getTreeSnapshot'
        ? 'readTree'
        : method;
  const methods = kernel as unknown as Record<string, unknown>;
  const handler = methods[target];
  if (typeof handler !== 'function' || !Array.isArray(args) || args.length > 4) {
    throw Object.assign(new Error('Invalid Agent kernel call'), {
      code: 'INVALID_INPUT',
      faultDomain: 'edge',
    });
  }
  return handler.apply(kernel, args);
}
