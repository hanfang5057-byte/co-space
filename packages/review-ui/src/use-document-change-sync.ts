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
import { createDocumentChangeSync } from './document-change-sync.ts';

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
  useEffect(() => {
    if (typeof adapter?.reviewApi?.request !== 'function') return undefined;
    const subscribe = supportsCapability(adapter.capabilities, 'documents.changes.subscribe')
      ? reviewApi?.subscribeChanges
      : undefined;
    const sync = createDocumentChangeSync({
      request: ((method: string, args?: Record<string, unknown>) =>
        reviewApi.request(
          method as import('../../adapter-contract/src/index.ts').ReviewApiMethod,
          args as never,
        )) as import('./document-change-sync.ts').Request,
      subscribe,
      getTarget: () => target.current,
      onListRefresh: async () => latest.current.onListRefresh?.(),
      onDeleted: (docId) => latest.current.onDeleted?.(docId),
    });
    sync.start();
    return () => sync.stop();
  }, [capabilities, reviewApi]);
}
