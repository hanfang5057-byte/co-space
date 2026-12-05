/**
 * React binding for the shared document-change controller.
 *
 * Both the workbench page and every right-Sidebar tab mount this hook, so a
 * document change reaches whichever surface is on screen instead of only the
 * page.
 */
import { useEffect, useRef } from 'react';
import { supportsCapability } from '../../adapter-contract/src/index.js';
import { createDocumentChangeSync } from './document-change-sync.js';

/**
 * Subscribe one surface to Space document changes.
 * @param {object} adapter - host adapter exposing `core.request` and optional `changes.subscribe`.
 * @param {object} options - surface-owned callbacks and active document.
 * @param {string|null} [options.docId] - document this surface currently shows.
 * @param {number|null} [options.revision] - UI revision the surface already has.
 * @param {(docId: string) => Promise<any>|any} [options.reload] - reload the active document.
 * @param {() => Promise<Array<object>|void>|Array<object>|void} [options.onListRefresh] - refresh the document list; an array result is authoritative.
 * @param {(docId: string) => void} [options.onDeleted] - active document disappeared.
 * @returns {void}
 */
export function useDocumentChangeSync(adapter, options = {}) {
  const target = useRef(null);
  target.current = {
    docId: options.docId ?? null,
    revision: Number.isInteger(options.revision) ? options.revision : null,
    revisionRef: options.revisionRef,
    reload: options.reload,
  };
  const latest = useRef(options);
  latest.current = options;
  const capabilities = adapter?.capabilities;
  const changes = adapter?.changes;
  const core = adapter?.core;
  useEffect(() => {
    if (typeof adapter?.core?.request !== 'function') return undefined;
    const subscribe = supportsCapability(adapter.capabilities, 'documents.changes.subscribe')
      ? adapter.changes?.subscribe
      : undefined;
    const sync = createDocumentChangeSync({
      request: (method, args) => adapter.core.request(method, args ?? {}),
      subscribe,
      getTarget: () => target.current,
      onListRefresh: () => latest.current.onListRefresh?.(),
      onDeleted: docId => latest.current.onDeleted?.(docId),
    });
    sync.start();
    return () => sync.stop();
  }, [capabilities, changes, core]);
}
