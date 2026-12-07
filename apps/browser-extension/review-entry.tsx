import { createRoot } from 'react-dom/client';
import { BROWSER_EXTENSION_VERSION } from './version.ts';
import { SpaceApp } from '../../packages/review-ui/src/SpaceApp.tsx';
import {
  ADAPTER_CONTRACT_VERSION,
  createReviewApi,
  resolveAdapterCapabilities,
  validateReviewChangeEvent,
  validateReviewApiResult,
} from '../../packages/adapter-contract/src/index.ts';
import type {
  HostCapability,
  ReviewApiMethod,
  ReviewApiRequestMap,
  ReviewApiResultMap,
} from '../../packages/adapter-contract/src/index.ts';
import { safeErrorCode, safeOperation } from '../../packages/diagnostics/src/index.ts';
import {
  browserDiagnostic,
  browserDiagnosticsSnapshot,
  newRequestId,
} from '../../packages/diagnostics/src/browser.ts';
import '../../packages/review-ui/src/space.css';
import './ui.css';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

async function request<K extends ReviewApiMethod>(
  method: K,
  args: ReviewApiRequestMap[K],
): Promise<ReviewApiResultMap[K]> {
  const requestId = newRequestId();
  const recordFailure = (errorCode: string, phase: string, faultDomain: string = 'unknown') => {
    browserDiagnostic('request.failure', {
      level: 'error',
      operation: safeOperation(method),
      outcome: 'failure',
      errorCode,
      faultDomain,
      requestId,
      phase,
    });
    const record = browserDiagnosticsSnapshot().at(-1);
    if (record?.requestId === requestId)
      console.error('[CoSpace diagnostics] request.failure', record);
  };
  let response: unknown;
  try {
    response = await chrome.runtime.sendMessage({ type: 'review-api', method, args });
  } catch {
    recordFailure('REQUEST_FAILED', 'request-send');
    throw Object.assign(new Error('Extension request failed'), {
      code: 'REQUEST_FAILED',
      requestId,
    });
  }
  const resultEnvelope = isRecord(response) ? response : {};
  if (resultEnvelope.ok !== true) {
    const code = safeErrorCode({ code: resultEnvelope.code });
    recordFailure(
      code,
      typeof resultEnvelope.phase === 'string' ? resultEnvelope.phase : 'response-error',
      typeof resultEnvelope.faultDomain === 'string' ? resultEnvelope.faultDomain : undefined,
    );
    throw Object.assign(new Error('Extension operation failed'), { code, requestId });
  }
  const payload = isRecord(resultEnvelope.result) ? resultEnvelope.result : {};
  if (payload.status === 'conflicted' || payload.status === 'already_decided') {
    browserDiagnostic('request.complete', {
      level: 'info',
      operation: safeOperation(method),
      outcome: 'rejected',
      errorCode: 'DECISION_CONFLICT',
      faultDomain: 'core',
      requestId,
      ...(method === 'decide' ? { phase: 'decide-write' } : {}),
    });
  }
  return validateReviewApiResult(method, resultEnvelope.result);
}
const supports: HostCapability[] = [];
if (typeof Blob !== 'undefined' && typeof URL?.createObjectURL === 'function')
  supports.push('files.export.save');
if (typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function')
  supports.push('clipboard.write');
supports.push('documents.changes.subscribe');
const adapter = {
  reviewApi: createReviewApi({
    request,
    subscribeChanges: (listener) => {
      const receive = (message: unknown) => {
        if (
          message !== null &&
          typeof message === 'object' &&
          'type' in message &&
          message.type === 'review-change' &&
          'event' in message
        ) {
          const event = validateReviewChangeEvent(message.event);
          if (event) listener(event);
        }
      };
      chrome.runtime.onMessage.addListener(receive);
      return () => chrome.runtime.onMessage.removeListener(receive);
    },
  }),
  diagnostics: { host: 'browser-extension', version: BROWSER_EXTENSION_VERSION },
  files: {
    saveExport: async ({
      name,
      type,
      bytes,
    }: {
      name: string;
      type: string;
      bytes: Uint8Array;
    }): Promise<boolean> => {
      const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type }));
      const link = document.createElement('a');
      link.href = url;
      link.download = name;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      return true;
    },
  },
  clipboard: { writeText: (text: string) => navigator.clipboard.writeText(text) },
  navigation: {
    getDocumentId: () => new URL(location.href).searchParams.get('id'),
    setDocumentId: (id: string | null, { replace = false }: { replace?: boolean } = {}) => {
      const url = new URL(location.href);
      if (id) url.searchParams.set('id', id);
      else url.searchParams.delete('id');
      history[replace ? 'replaceState' : 'pushState']({}, '', url);
    },
  },
  capabilities: resolveAdapterCapabilities(
    {
      id: 'cospace-browser-extension',
      version: BROWSER_EXTENSION_VERSION,
      contractVersion: ADAPTER_CONTRACT_VERSION,
      capabilities: supports,
    },
    supports,
  ),
};
const root = document.getElementById('root');
if (!root) throw new Error('Missing review root element');
createRoot(root).render(<SpaceApp adapter={adapter} />);
