import { documentSummary } from './documents.js';

/** Dispatch the shared review page contract into the host and storage neutral kernel. */
export async function dispatchReviewApi(kernel, method, args = {}) {
  switch (method) {
    case 'listSpaces': return [{ id: 'personal', name: 'Space' }];
    case 'listDocuments':
    case 'getDocumentSummaries': return (await kernel.listDocuments()).map(documentSummary);
    case 'getTreeSnapshot': { const tree = await kernel.readTree(); return { ...tree, documents: tree.documents.map(documentSummary) }; }
    case 'createFolder': return kernel.createFolder({ parentId: args.parentId ?? null, name: args.name, baseTreeRevision: args.baseTreeRevision, operationId: args.operationId });
    case 'moveNode': return kernel.mutateTree({ type: 'moveNode', nodeId: args.nodeId, parentId: args.parentId ?? null, beforeNodeId: args.beforeNodeId ?? null, baseTreeRevision: args.baseTreeRevision, operationId: args.operationId });
    case 'deleteFolder': return kernel.mutateTree({ type: 'deleteFolder', nodeId: args.nodeId, baseTreeRevision: args.baseTreeRevision, operationId: args.operationId });
    case 'renameFolder': return kernel.mutateTree({ type: 'renameFolder', nodeId: args.nodeId, name: args.name, baseTreeRevision: args.baseTreeRevision, operationId: args.operationId });
    case 'createDocument': return kernel.createDocument({ ...args, ...(args.title === undefined && args.content === undefined ? { title: 'Untitled document' } : {}) });
    case 'readDocument': return kernel.readReviewDocument(args.docId);
    case 'readCollaboration': return { global: await kernel.readInstructions('global'), document: args.docId ? await kernel.readInstructions('document', args.docId) : null };
    case 'saveInstructions': return kernel.saveInstructions(args);
    case 'deleteDocument': return kernel.deleteDocument(args);
    case 'decide': { const result = await kernel.decide(args); return { ...result, document: await kernel.readReviewDocument(args.docId) }; }
    case 'updateDocument': return kernel.updateContent(args);
    case 'listComments': return (await kernel.readReviewDocument(args.docId))?.comments || [];
    case 'createComment': return kernel.createComment(args);
    case 'deleteComment': return kernel.deleteComment(args);
    default: throw Object.assign(new Error('Unsupported Review API method'), { code: 'METHOD_NOT_FOUND', faultDomain: 'edge' });
  }
}

/** Invoke an Agent kernel operation without reshaping its positional arguments. */
export function dispatchAgentKernelCall(kernel, method, args) {
  if (!['createDocument', 'readReviewDocument', 'readInstructions', 'listSuggestions', 'propose', 'proposeWithComment', 'proposeBatchWithComment', 'readDocument'].includes(method)) {
    throw Object.assign(new Error('Unsupported Agent kernel operation'), { code: 'METHOD_NOT_FOUND', faultDomain: 'edge' });
  }
  const target = method === 'readDocument' ? 'readReviewDocument' : method;
  if (typeof kernel?.[target] !== 'function' || !Array.isArray(args) || args.length > 4) {
    throw Object.assign(new Error('Invalid Agent kernel call'), { code: 'INVALID_INPUT', faultDomain: 'edge' });
  }
  return kernel[target](...args);
}
