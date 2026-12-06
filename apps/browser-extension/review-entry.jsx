import React from 'react';
import { createRoot } from 'react-dom/client';
import { BROWSER_EXTENSION_VERSION } from './version.js';
import { SpaceApp } from '../../packages/review-ui/src/SpaceApp.jsx';
import { ADAPTER_CONTRACT_VERSION, createReviewApi, resolveAdapterCapabilities } from '../../packages/adapter-contract/src/index.js';
import { safeErrorCode, safeOperation } from '../../packages/diagnostics/src/index.js';
import { browserDiagnostic, browserDiagnosticsSnapshot, newRequestId } from '../../packages/diagnostics/src/browser.js';
import '../../packages/review-ui/src/space.css';
import './ui.css';

async function request(method, args = {}) {
  const requestId = newRequestId();
  const recordFailure = (errorCode, phase, faultDomain = 'unknown') => {
    browserDiagnostic('request.failure', { level: 'error', operation: safeOperation(method), outcome: 'failure', errorCode, faultDomain, requestId, phase });
    const record = browserDiagnosticsSnapshot().at(-1);
    if (record?.requestId === requestId) console.error('[CoSpace diagnostics] request.failure', record);
  };
  let response;
  try {
    response = await chrome.runtime.sendMessage({ type: 'review-api', method, args });
  } catch {
    recordFailure('REQUEST_FAILED', 'request-send');
    throw Object.assign(new Error('Extension request failed'), { code: 'REQUEST_FAILED', requestId });
  }
  if (!response?.ok) {
    const code = safeErrorCode({ code: response?.code });
    recordFailure(code, response?.phase || 'response-error', response?.faultDomain);
    throw Object.assign(new Error('Extension operation failed'), { code, requestId });
  }
  if (response.result?.status === 'conflicted' || response.result?.status === 'already_decided') {
    browserDiagnostic('request.complete', { level: 'info', operation: safeOperation(method), outcome: 'rejected', errorCode: 'DECISION_CONFLICT', faultDomain: 'core', requestId, ...(method === 'decide' ? { phase: 'decide-write' } : {}) });
  }
  return response.result;
}
const supports = [];
if (typeof Blob !== 'undefined' && typeof URL?.createObjectURL === 'function') supports.push('files.export.save');
if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function') supports.push('clipboard.write');
supports.push('documents.changes.subscribe');
const adapter = {
  reviewApi: createReviewApi({ request, subscribeChanges: listener => {
    const receive = message => {
      if (message?.type === 'review-change') listener(message.event);
    };
    chrome.runtime.onMessage.addListener(receive);
    return () => chrome.runtime.onMessage.removeListener(receive);
  } }),
  diagnostics: { host: 'browser-extension', version: BROWSER_EXTENSION_VERSION },
  files: { saveExport: ({ name, type, bytes }) => {
    const url = URL.createObjectURL(new Blob([bytes], { type }));
    const link = document.createElement('a'); link.href = url; link.download = name; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000); return true;
  } },
  clipboard: { writeText: text => navigator.clipboard.writeText(text) },
  navigation: {
    getDocumentId: () => new URL(location.href).searchParams.get('id'),
    setDocumentId: (id, { replace = false } = {}) => {
      const url = new URL(location.href); if (id) url.searchParams.set('id', id); else url.searchParams.delete('id');
      history[replace ? 'replaceState' : 'pushState']({}, '', url);
    },
  },
  capabilities: resolveAdapterCapabilities({ id: 'cospace-browser-extension', version: BROWSER_EXTENSION_VERSION, contractVersion: ADAPTER_CONTRACT_VERSION, capabilities: ['files.export.save', 'clipboard.write'] }, supports),
};
createRoot(document.getElementById('root')).render(<SpaceApp adapter={adapter}/>);
