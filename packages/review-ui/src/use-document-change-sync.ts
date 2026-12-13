/**
 * React binding for the shared document-change controller.
 *
 * Both the workbench page and every right-Sidebar tab mount this hook, so a
 * document change reaches whichever surface is on screen instead of only the
 * page.
 */
import { useEffect, useRef } from 'react';
import { supportsCapability } from '../../adapter-contract/src/index.ts';
import type { AdapterBridge } from '../../adapter-contract/src/index.ts';
import { browserDiagnostic } from '../../diagnostics/src/browser.ts';
import { safeErrorCode, safeFaultDomain, safeOperation } from '../../diagnostics/src/index.ts';
import { createDocumentChangeSync } from './document-change-sync.ts';

// A surface can retry often while a host is down; keep its report frequency
// bounded so the page-local diagnostics buffer stays useful.
const failureReportWindowMs = 60_000;

interface Options {
  docId?: string | null;
  revision?: number | null;
  revisionRef?: { current: number | null };
  reload?: (docId: string) => Promise<unknown> | unknown;
  onListRefresh?: () =>
    | Promise<Array<{ id: string; revision?: number }> | void>
    | Array<{ id: string; revision?: number }>
    | void;
  onDeleted?: (docId: string) => void;
  /** Apply live events even when the document surface is in a background tab. */
  receiveWhileHidden?: boolean;
}

/**
 * Subscribe one surface to Space document changes.
 * @param {object} adapter - host adapter exposing the shared `reviewApi` contract.
 * @param {object} options - surface-owned callbacks and active document.
 * @param {string|null} [options.docId] - document this surface currently shows.
 * @param {number|null} [options.revision] - UI revision the surface already has.
 * @param {(docId: string) => Promise<unknown>|unknown} [options.reload] - reload the active document.
 * @param {() => Promise<Array<object>|void>|Array<object>|void} [options.onListRefresh] - refresh the document list; an array result is authoritative.
 * @param {(docId: string) => void} [options.onDeleted] - active document disappeared.
 * @returns {void}
 */
export function useDocumentChangeSync(adapter: AdapterBridge, options: Options = {}): void {
  const target = useRef<{
    docId: string | null;
    revision: number | null;
    revisionRef?: { current: number | null };
    reload?: Options['reload'];
  } | null>(null);
  target.current = {
    docId: options.docId ?? null,
    revision:
      typeof options.revision === 'number' && Number.isInteger(options.revision)
        ? options.revision
        : null,
    revisionRef: options.revisionRef,
    reload: options.reload,
  };
  const latest = useRef(options);
  latest.current = options;
  const capabilities = adapter?.capabilities;
  const reviewApi = adapter?.reviewApi;
  const receiveWhileHidden = options.receiveWhileHidden;
  useEffect(() => {
    const api = adapter?.reviewApi;
    if (!api || typeof api.request !== 'function') return undefined;
    const reportedAt = new Map<string, number>();
    const changeFeed = api.subscribeChanges;
    const subscribe =
      supportsCapability(adapter.capabilities, 'documents.changes.subscribe') &&
      typeof changeFeed === 'function'
        ? (listener: Parameters<typeof changeFeed>[0], onStatus?: (state: string) => void) =>
            changeFeed.call(api, listener, onStatus)
        : undefined;
    const sync = createDocumentChangeSync({
      request: ((method: string, args?: Record<string, unknown>) =>
        api.request(
          method as import('../../adapter-contract/src/index.ts').ReviewApiMethod,
          args as never,
        )) as import('./document-change-sync.ts').Request,
      subscribe,
      receiveWhileHidden,
      getTarget: () => target.current,
      onListRefresh: async () => latest.current.onListRefresh?.(),
      onDeleted: (docId) => latest.current.onDeleted?.(docId),
      onFailure: ({ operation, error }) => {
        const safeName = safeOperation(operation);
        const errorCode = safeErrorCode(error);
        const key = `${safeName}:${errorCode}`;
        const now = Date.now();
        const previous = reportedAt.get(key);
        if (previous !== undefined && now - previous < failureReportWindowMs) return;
        reportedAt.set(key, now);
        browserDiagnostic('sync.failure', {
          level: 'warn',
          operation: safeName,
          outcome: 'failure',
          errorCode,
          faultDomain: safeFaultDomain(error),
        });
      },
    });
    sync.start();
    return () => sync.stop();
  }, [capabilities, reviewApi, receiveWhileHidden]);
}
