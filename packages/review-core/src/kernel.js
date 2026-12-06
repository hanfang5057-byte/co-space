import {
  applySuggestionDecision, proposeSuggestion, proposeSuggestions, updateDocumentContent,
  validateDecisionBatch, evaluateSuggestionBatch, validateSuggestionBatch,
} from './suggestions.js';
import { createComment, deleteComment, linkSuggestionsToComment, assertDocumentCanBeDeleted, selectSuggestions, prepareCommentSend, finishCommentSend, recoverInterruptedCommentSends } from './comments.js';
import { applyTreeCommand, validateTreeParent } from './tree.js';
import { normalizeDocumentContent, documentTitle, nextTreeOrder, presentReviewDocument } from './documents.js';
import { updateCollaborationInstructions } from './collaboration.js';
import { assertReviewStorage } from './storage-contract.js';

const payload = (operation, input) => ({ operation, input });

/** Host- and storage-neutral review use cases. All persistence is injected. */
export class ReviewKernel {
  constructor(storage, { createId = () => globalThis.crypto?.randomUUID?.(), now = () => new Date().toISOString() } = {}) {
    this.storage = assertReviewStorage(storage);
    this.createId = createId;
    this.now = now;
  }

  readDocument(id) { return this.storage.readDocument(id); }
  listDocuments() { return this.storage.listDocuments(); }
  readTree() { return this.storage.readTree(); }
  readInstructions(scope, docId) { return this.storage.readInstructions(scope, docId); }

  async readReviewDocument(id) {
    const document=await this.storage.readDocument(id);
    if(!document) return null;
    return presentReviewDocument(document);
  }

  async listSuggestions(id, status = 'all') {
    const document = await this.storage.readDocument(id);
    if (!document) return null;
    return { id, version: document.version, suggestions: selectSuggestions(document.suggestions, status) };
  }

  propose(input) {
    return this.storage.transactDocument(input.docId, undefined, input.operationId, payload('propose', input), document =>
      proposeSuggestion(document, input, { createId: this.createId, createdAt: this.now }));
  }

  proposeWithComment(input) {
    return this.storage.transactDocument(input.docId, undefined, input.operationId, payload('proposeWithComment', input), document => {
      const result=proposeSuggestion(document,input,{createId:this.createId,createdAt:this.now});
      linkSuggestionsToComment(document,{commentId:input.commentId,suggestionIds:[result.suggestion.id],operationId:input.operationId,updatedAt:this.now()});
      return result;
    });
  }

  proposeBatch({ docId, baseVersion, suggestions }) {
    validateSuggestionBatch(suggestions);
    const operationId = suggestions[0].operationId;
    return this.storage.transactDocument(docId, undefined, operationId, payload('proposeBatch', { docId, baseVersion, suggestions }), document =>
      proposeSuggestions(document, { baseVersion, suggestions }, { createId: this.createId, createdAt: this.now }));
  }

  proposeBatchWithComment(input) {
    validateSuggestionBatch(input.suggestions);
    const operationId=input.suggestions[0].operationId;
    return this.storage.transactDocument(input.docId,undefined,operationId,payload('proposeBatch',input),document=>{
      const result=proposeSuggestions(document,input,{createId:this.createId,createdAt:this.now});
      if(input.commentId)linkSuggestionsToComment(document,{commentId:input.commentId,suggestionIds:result.results.map(item=>item.suggestion.id),operationId,updatedAt:this.now()});
      return result;
    });
  }

  decide(input) {
    return this.storage.transactDocument(input.docId, input.revision, input.operationId, payload('decide', input), document => {
      const result=applySuggestionDecision(document,input);
      if(result.status==='accepted')document.updatedAt=this.now();
      return result;
    });
  }

  decideBatch(decisions) {
    validateDecisionBatch(decisions);
    const { docId } = decisions[0];
    return this.storage.transactDocument(docId, undefined, decisions[0].operationId, payload('decideBatch', decisions), document => {
      const outcome = evaluateSuggestionBatch(document, decisions);
      Object.assign(document, outcome.document);
      return outcome.results;
    });
  }

  updateContent(input) {
    return this.storage.transactDocument(input.docId, undefined, input.operationId, payload('updateContent', input), document => {
      const result=updateDocumentContent(document,input);
      if(!result.unchanged)document.updatedAt=this.now();
      return result;
    });
  }

  createComment(input) {
    return this.storage.transactDocument(input.docId, input.revision, input.operationId, payload('createComment', input), document =>
      createComment(document, input, { createId: this.createId, createdAt: this.now }).comment);
  }

  deleteComment(input) {
    return this.storage.transactDocument(input.docId, input.revision, input.operationId, payload('deleteComment', input), document =>
      deleteComment(document, input.commentId));
  }

  async findSend(operationId) {
    for (const document of await this.storage.listDocuments()) {
      const comment = document.comments.find(item => item.send?.operationId === operationId || item.requestId === operationId);
      if (comment) return { sessionId: comment.send?.sessionId, status: comment.send?.status ?? comment.status, docId: document.id };
    }
    return undefined;
  }

  async prepareSend(input) {
    const prior=await this.findSend(input.operationId);
    const result=await this.storage.transactDocument(input.docId, undefined, input.operationId, payload('prepareSend', input), document =>
      prepareCommentSend(document, input));
    return prior?{...result,status:prior.status??result.status,replay:true}:result;
  }

  async finishSend(input) {
    const send = await this.findSend(input.operationId);
    if (!send) throw Object.assign(new Error('Send not found'), { code: 'SEND_NOT_FOUND', faultDomain: 'core' });
    return this.storage.transactDocument(send.docId, undefined, undefined, payload('finishSend', input), document => finishCommentSend(document, input));
  }

  async recoverInterruptedSends() {
    const documents = await this.storage.listDocuments();
    const recovered = [];
    for (const document of documents) {
      if (!document.comments.some(comment => comment.status === 'sending' || comment.send?.status === 'sending')) continue;
      const result = await this.storage.transactDocument(document.id, undefined, undefined, payload('recoverInterruptedSends', { docId: document.id }), current => recoverInterruptedCommentSends(current));
      if (result) recovered.push(document.id);
    }
    return recovered;
  }

  createDocument(input) {
    const content = normalizeDocumentContent(input);
    return this.storage.transactTree(input.baseTreeRevision, input.operationId, payload('createDocument', { ...input, content }), tree => {
      const parentId = validateTreeParent(tree.nodes, input.parentId);
      const id = this.createId();
      const createdAt = this.now();
      const document = { id, title: documentTitle(content), content, version: 0, comments: [], suggestions: [], parentId, sortOrder: nextTreeOrder(tree.nodes, parentId), createdAt, updatedAt: createdAt };
      tree.documents.push(document);
      tree.nodes.push({ id: `document:${id}`, kind: 'document', documentId: id, parentId, sortOrder: document.sortOrder, createdAt: document.createdAt, updatedAt: document.updatedAt });
      return { id, title: documentTitle(content), version: 0, content };
    });
  }

  createFolder(input) {
    return this.storage.transactTree(input.baseTreeRevision, input.operationId, payload('createFolder', input), tree => {
      const { nodes, result } = applyTreeCommand(tree, { type: 'createFolder', parentId: input.parentId, name: input.name }, { createId: this.createId, now: this.now });
      tree.nodes = nodes;
      return result;
    });
  }

  mutateTree(input) {
    const { type, nodeId, parentId, beforeNodeId, name } = input;
    return this.storage.transactTree(input.baseTreeRevision, input.operationId, payload(type, input), tree => {
      const { nodes, result } = applyTreeCommand(tree, { type, nodeId, parentId, beforeNodeId, name }, { createId: this.createId, now: this.now });
      tree.nodes = nodes;
      if (type === 'moveNode') {
        for (const node of nodes.filter(item => item.kind === 'document')) {
          const document = tree.documents.find(item => item.id === node.documentId);
          if (document) { document.parentId = node.parentId; document.sortOrder = node.sortOrder; }
        }
      }
      return result;
    });
  }

  deleteDocument({ docId, baseTreeRevision, operationId }) {
    return this.storage.transactTree(baseTreeRevision, operationId, payload('deleteDocument', { docId }), tree => {
      const document = tree.documents.find(item => item.id === docId);
      assertDocumentCanBeDeleted(document);
      tree.documents = tree.documents.filter(item => item.id !== docId);
      tree.nodes = tree.nodes.filter(item => item.id !== `document:${docId}`);
      delete tree.instructions[`doc:${docId}`];
      return { id: docId, deleted: true };
    });
  }

  saveInstructions(input) {
    return this.storage.transactInstructions(input, payload('saveInstructions', input), currentVersion =>
      updateCollaborationInstructions({ ...input, currentVersion, updatedAt: this.now }));
  }
}
