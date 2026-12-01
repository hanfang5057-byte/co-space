'use strict';
const { openCore } = require('./index.cjs');

// Adapter from the stable DSH host service surface to the shared Rust core.
function createServices(native, home, options = {}) {
  const core = openCore(native, home, { now: options.now || (() => new Date().toISOString()), uuid: options.uuid || (() => globalThis.crypto.randomUUID()) });
  const listeners = new Set();
  let cursor = 0;
  let closed = false;
  const invoke = (method, input = {}) => core.invoke(method, input);
  const drain = () => {
    const change = invoke('getChangesAfter', { cursor });
    cursor = change.cursor;
    if (change.reset) return;
    for (const event of change.events) {
      for (const listener of listeners) { try { listener(event); } catch { /* observer failures do not affect writes */ } }
    }
  };
  const mutate = (method, input) => { const result = invoke(method, input); drain(); return result; };
  const space = {
    listSpaces: () => invoke('listSpaces'),
    listDocuments: () => invoke('listDocuments'),
    getDocumentSummaries: () => invoke('getDocumentSummaries'),
    getDocumentRevision: docId => invoke('getDocumentRevision', { docId }),
    getChangesAfter: position => invoke('getChangesAfter', { cursor: position }),
    subscribeChanges(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    createDocument: input => mutate('createDocument', input),
    readDocument: docId => invoke('readDocument', { docId }),
    listSuggestions: (docId, status = 'all') => invoke('listSuggestions', { docId, status }),
    deleteDocument: docId => mutate('deleteDocument', { docId }),
    propose: input => mutate('propose', input),
    proposeWithComment: input => mutate('proposeWithComment', input),
    proposeBatch: input => mutate('proposeBatch', input),
    decide: input => mutate('decide', input),
    decideBatch: input => mutate('decideBatch', input),
    updateContent: input => mutate('updateContent', input),
    createComment: input => mutate('createComment', input),
    deleteComment: input => mutate('deleteComment', input),
    listComments: docId => invoke('listComments', { docId }),
    completeCommentProcessing: input => mutate('completeCommentProcessing', input),
    linkCommentSuggestion: input => mutate('linkCommentSuggestion', input),
    findSend: operationId => invoke('findSend', { operationId }) ?? undefined,
    prepareSend: input => mutate('prepareSend', input),
    finishSend: input => mutate('finishSend', input),
    markInterruptedUnknown: () => { invoke('markInterruptedUnknown'); },
    close() { if (!closed) { closed = true; listeners.clear(); core.close(); } },
  };
  const collaboration = {
    readInstructions: docId => invoke('readCollaboration', { docId }),
    saveInstructions: input => invoke('saveInstructions', input),
    close() {}, // The space service owns the shared native handle.
  };
  return { space, collaboration };
}
module.exports = { createServices };
