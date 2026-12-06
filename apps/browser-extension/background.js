import { BRIDGE_PROTOCOL_VERSION, NATIVE_HOST_NAME } from '../agent-co-space/native-host-config.js';
import { ReviewKernel, dispatchReviewApi } from '../../packages/review-core/index.js';
import { IndexedDbReviewStorage } from '../../packages/storage-indexeddb/index.js';
import { assertReviewApiMethod, createReviewApi } from '../../packages/adapter-contract/src/index.js';
import { dispatchKernelBridgeCall, unpackKernelArguments } from '../../packages/transport-mcp/kernel-bridge.js';
import { safeErrorCode, safeFaultDomain } from '../../packages/diagnostics/src/index.js';
const reviewKernel = new ReviewKernel(new IndexedDbReviewStorage({ onCommit: publishCommittedChange }));
const reviewApi = createReviewApi({ request: (method, args) => dispatchReviewApi(reviewKernel, method, args) });
function responseErrorCode(error) { const code=safeErrorCode(error);return code==='INTERNAL_ERROR'?'EXTENSION_OPERATION_FAILED':code; }
// Keep only the active Native Messaging connection and its in-flight replies.
// The Port is also the intentional service-worker keepalive while the host is online.
let port;
let nextId = 0;
const pending = new Map();

function connectHost() {
  if (port) return port;
  port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  port.onMessage.addListener(message => {
    if (message.kind === 'mcp-request') {
      void (async () => {
        try {
          const result = await dispatchKernelBridgeCall(reviewKernel, message.method, unpackKernelArguments(message.args));
          const response = JSON.stringify({ id: message.id, result });
          if (new TextEncoder().encode(response).byteLength > 900 * 1024) {
            port?.postMessage({ id: message.id, error: { code: 'RESULT_TOO_LARGE', message: 'This result exceeds the browser bridge message limit. Use outline or range reads for large documents.' } });
          } else port?.postMessage({ id: message.id, result });
        } catch (error) { port?.postMessage({ id: message.id, error: { code: error.code || 'EXTENSION_OPERATION_FAILED', message: error.message } }); }
      })();
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    message.error ? waiter.reject(Object.assign(new Error(message.error.message), { code: message.error.code })) : waiter.resolve(message.result);
  });
  port.onDisconnect.addListener(() => {
    port = null;
    for (const waiter of pending.values()) waiter.reject(new Error('Native bridge disconnected'));
    pending.clear();
    void broadcast({ type: 'bridge-state', connected: false });
  });
  return port;
}

async function broadcast(message) { try { await chrome.runtime.sendMessage(message); } catch {} }
function publishCommittedChange(change) {
  for (const item of change?.documentsChanged || []) {
    void broadcast({ type: 'review-change', event: { type: 'changed', documentId: item.id, ...(Number.isInteger(item.revision) ? { revision: item.revision } : {}), ...(item.deleted ? { deleted: true } : {}), kinds: ['document.changed'] } });
  }
  if (Number.isInteger(change?.treeRevision)) void broadcast({ type: 'review-change', event: { type: 'tree.changed', treeRevision: change.treeRevision } });
}

function hostRequest(method, payload = {}) {
  const active = connectHost();
  const id = `r${++nextId}`;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    active.postMessage({ id, method, payload });
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return;
  if (message.type === 'review-change' || message.type === 'bridge-state') return;
  void (async () => {
    try {
      let result;
      if (message.type === 'review-api') { assertReviewApiMethod(message.method); result = await reviewApi.request(message.method, message.args || {}); }
      else if (message.type === 'read-document') result = await reviewKernel.readReviewDocument(message.id);
      else if (message.type === 'decide') { const decision = await reviewKernel.decide({ docId: message.id, revision: message.revision, operationId: message.operationId, suggestionId: message.suggestionId, decision: message.decision }); result = { ...decision, document: await reviewKernel.readReviewDocument(message.id) }; }
      else if (message.type === 'comment') result = await reviewKernel.createComment({ docId: message.id, revision: message.revision, operationId: message.operationId || crypto.randomUUID(), quote: message.quote, body: message.text, anchor: message.anchor });
      else if (message.type === 'bridge-ping') result = await hostRequest('ping', { protocolVersion: BRIDGE_PROTOCOL_VERSION });
      else if (message.type === 'bridge-state-query') result = { connected: Boolean(port) };
      else throw new Error('Unknown extension request');
      sendResponse({ ok: true, result });
    } catch (error) {
      const code = responseErrorCode(error);
      const faultDomain = safeFaultDomain(error);
      sendResponse({ ok: false, code, faultDomain, phase: error.phase || 'message-handler' });
    }
  })();
  return true;
});
