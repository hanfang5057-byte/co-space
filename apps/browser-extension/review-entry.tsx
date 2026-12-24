import { createRoot } from 'react-dom/client';
import { useEffect, useState } from 'react';
import { ConflictPage } from './conflict-page.tsx';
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
import './popup-tokens.css';
import { translateExtension, translateReview } from './i18n.ts';
import { subscribeExtensionChanges } from './change-channel.ts';
import {
  createBrowserSampleOfferStore,
  sampleLanguageFromLocale,
} from '../../packages/sample-workspace/src/index.ts';
import './ui.css';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

type ProfileBackupRequest =
  | { type: 'backup-export' }
  | { type: 'backup-import'; backupText: string }
  | { type: 'backup-integrity' }
  | { type: 'backup-repair' }
  | { type: 'backup-export-plan' }
  | { type: 'backup-export-part'; token: string; index: number }
  | { type: 'backup-import-begin' }
  | { type: 'backup-import-part'; token: string; index: number; text: string }
  | { type: 'backup-import-finish'; token: string };

function readRestoreResult(result: unknown): {
  documents: number;
  folders: number;
  preserved?: number;
} {
  if (
    !isRecord(result) ||
    typeof result.documents !== 'number' ||
    !Number.isSafeInteger(result.documents) ||
    result.documents < 0 ||
    typeof result.folders !== 'number' ||
    !Number.isSafeInteger(result.folders) ||
    result.folders < 0 ||
    (result.preserved !== undefined &&
      (typeof result.preserved !== 'number' ||
        !Number.isSafeInteger(result.preserved) ||
        result.preserved < 0))
  )
    throw Object.assign(new Error('Invalid profile restore result'), { code: 'INVALID_INPUT' });
  return {
    documents: result.documents,
    folders: result.folders,
    ...(typeof result.preserved === 'number' ? { preserved: result.preserved } : {}),
  };
}

async function requestProfileBackup(request: ProfileBackupRequest): Promise<unknown> {
  let raw: unknown;
  try {
    raw = await chrome.runtime.sendMessage(request);
  } catch {
    throw Object.assign(new Error('Profile backup request failed'), { code: 'REQUEST_FAILED' });
  }
  const response = isRecord(raw) ? raw : {};
  if (response.ok !== true) {
    throw Object.assign(new Error('Profile backup request failed'), {
      code: safeErrorCode({ code: response.code }),
    });
  }
  return response.result;
}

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
export function reviewDocumentIdFromUrl(href: string): string | null {
  try {
    const value = new URL(href).searchParams.get('id');
    return typeof value === 'string' && value.length > 0 ? value : null;
  } catch {
    return null;
  }
}

export function reviewUrlForDocument(href: string, docId: string | null): string | null {
  try {
    const url = new URL(href);
    if (typeof docId === 'string' && docId.length > 0) url.searchParams.set('id', docId);
    else url.searchParams.delete('id');
    return url.href;
  } catch {
    return null;
  }
}

const navigation = {
  getDocumentId: () => reviewDocumentIdFromUrl(location.href),
  setDocumentId: (id: string | null, { replace = false }: { replace?: boolean } = {}) => {
    const next = reviewUrlForDocument(location.href, id);
    if (!next) return;
    history[replace ? 'replaceState' : 'pushState']({}, '', next);
  },
};
export const browserExtensionNavigation = navigation;
const adapter = {
  receiveChangesWhileHidden: true,
  sampleOnboarding: createBrowserSampleOfferStore(),
  reviewApi: createReviewApi({
    request,
    // The worker broadcasts one way, so the channel confirms itself with one
    // round trip; an unconfirmed listener keeps the controller's snapshot poll.
    subscribeChanges: (listener, onStatus) =>
      subscribeExtensionChanges({
        onEvent: (event) => {
          const valid = validateReviewChangeEvent(event);
          if (valid) listener(valid);
        },
        onStatus: (state) => {
          browserDiagnostic('stream.state', { level: 'info', outcome: state });
          onStatus?.(state);
        },
      }),
  }),
  prompts: {},
  diagnostics: { host: 'browser-extension', version: BROWSER_EXTENSION_VERSION },
  profileBackup: {
    export: async (): Promise<string> => {
      const result = await requestProfileBackup({ type: 'backup-export' });
      if (typeof result !== 'string')
        throw Object.assign(new Error('Invalid profile backup result'), { code: 'INVALID_INPUT' });
      return result;
    },
    restore: async (
      backupText: string,
    ): Promise<{ documents: number; folders: number; preserved?: number }> =>
      readRestoreResult(await requestProfileBackup({ type: 'backup-import', backupText })),
    exportParts: async (): Promise<{
      manifest: Record<string, unknown>;
      partCount: number;
      part(index: number): Promise<string>;
    }> => {
      const plan = await requestProfileBackup({ type: 'backup-export-plan' });
      if (
        !isRecord(plan) ||
        typeof plan.token !== 'string' ||
        typeof plan.parts !== 'number' ||
        !Number.isSafeInteger(plan.parts) ||
        plan.parts < 1 ||
        !isRecord(plan.manifest)
      )
        throw Object.assign(new Error('Invalid backup plan'), { code: 'INVALID_INPUT' });
      const token = plan.token;
      return {
        manifest: plan.manifest,
        partCount: plan.parts,
        part: async (index: number) => {
          const text = await requestProfileBackup({ type: 'backup-export-part', token, index });
          if (typeof text !== 'string')
            throw Object.assign(new Error('Invalid backup part'), { code: 'INVALID_INPUT' });
          return text;
        },
      };
    },
    restoreParts: async (
      parts: string[],
      manifestText?: string,
    ): Promise<{ documents: number; folders: number; preserved?: number }> => {
      const begin = await requestProfileBackup({ type: 'backup-import-begin' });
      if (!isRecord(begin) || typeof begin.token !== 'string')
        throw Object.assign(new Error('Invalid backup import'), { code: 'INVALID_INPUT' });
      const token = begin.token;
      for (let index = 0; index < parts.length; index += 1)
        await requestProfileBackup({
          type: 'backup-import-part',
          token,
          index,
          text: parts[index] ?? '',
        });
      return readRestoreResult(
        await requestProfileBackup({
          type: 'backup-import-finish',
          token,
          ...(manifestText === undefined ? {} : { manifestText }),
        }),
      );
    },
    integrity: async (): Promise<{ documents: number; folders: number }> => {
      const result = await requestProfileBackup({ type: 'backup-integrity' });
      if (
        !isRecord(result) ||
        typeof result.documents !== 'number' ||
        !Number.isSafeInteger(result.documents) ||
        result.documents < 0 ||
        typeof result.folders !== 'number' ||
        !Number.isSafeInteger(result.folders) ||
        result.folders < 0
      )
        throw Object.assign(new Error('Invalid integrity result'), { code: 'INVALID_INPUT' });
      return { documents: result.documents, folders: result.folders };
    },
    repair: async (): Promise<{ discarded: number }> => {
      const result = await requestProfileBackup({ type: 'backup-repair' });
      if (
        !isRecord(result) ||
        typeof result.discarded !== 'number' ||
        !Number.isSafeInteger(result.discarded) ||
        result.discarded < 0
      )
        throw Object.assign(new Error('Invalid repair result'), { code: 'INVALID_INPUT' });
      return { discarded: result.discarded };
    },
  },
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
  navigation,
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
document.documentElement.lang = translateExtension('htmlLang');
document.title = translateExtension('name');
const reviewLanguage = sampleLanguageFromLocale(document.documentElement.lang);
function ReviewPage() {
  const [inUse, setInUse] = useState(false);
  const [checking, setChecking] = useState(true);
  useEffect(() => {
    const listener = (value: unknown) => {
      if (isRecord(value) && value.type === 'bridge-state' && typeof value.inUse === 'boolean') {
        setInUse(value.inUse);
        setChecking(false);
      }
    };
    chrome.runtime.onMessage.addListener(listener);
    void chrome.runtime
      .sendMessage({ type: 'bridge-state-query' })
      .then((value: unknown) => {
        if (isRecord(value) && isRecord(value.result)) {
          setInUse(value.result.inUse === true);
        }
      })
      .catch(() => {})
      .finally(() => setChecking(false));
    return () => chrome.runtime.onMessage.removeListener(listener);
  }, []);
  async function retry() {
    setChecking(true);
    try {
      const value: unknown = await chrome.runtime.sendMessage({ type: 'bridge-ping' });
      if (isRecord(value) && value.ok === true) {
        setInUse(false);
      } else if (isRecord(value) && value.code === 'BRIDGE_IN_USE') setInUse(true);
    } finally {
      setChecking(false);
    }
  }
  return inUse ? (
    <ConflictPage onRetry={() => void retry().catch(() => {})} checking={checking} />
  ) : checking ? (
    <main className="space-service-unavailable" role="status">
      {translateExtension('popup.bridge.checking')}
    </main>
  ) : (
    <SpaceApp adapter={adapter} t={translateReview} language={reviewLanguage} />
  );
}
createRoot(root).render(<ReviewPage />);
