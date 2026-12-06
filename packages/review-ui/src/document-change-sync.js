/**
 * Shared document-change synchronisation.
 *
 * Every surface that shows Space documents must consume the same feed: the
 * workbench page keeps a document list, while each right-Sidebar tab keeps one
 * document. Keeping two copies of this logic is how the Sidebar ended up with
 * no subscription at all, so the controller lives here and each surface only
 * supplies what it owns.
 *
 * The controller is pure: no React, no DOM beyond an injectable visibility
 * probe, and no assumptions about which transport delivered the event.
 */
const DEFAULT_DEBOUNCE_MS = 120;
const DEFAULT_DELAY_MS = 15000;
const DEFAULT_MAX_DELAY_MS = 120000;

function hiddenByDefault() {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

const defaultTimers = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: handle => clearTimeout(handle),
};

/**
 * Build one change-sync controller.
 * @param {object} options - callbacks and timing policy.
 * @param {(method: string, args?: object) => Promise<any>} options.request - host API call.
 * @param {((listener: Function, onStatus?: Function) => Function)|undefined} options.subscribe - change feed; omitted means poll only.
 * @param {() => ({docId: string|null, revision: number|null, reload?: Function}|null)} options.getTarget - active document snapshot.
 * @param {(() => Promise<Array<object>|void>)|undefined} options.onListRefresh - surface list refresh; its result is authoritative when it returns an array.
 * @param {((docId: string) => void)|undefined} options.onDeleted - active document disappeared.
 * @param {number} [options.debounceMs] - coalescing window for feed events.
 * @param {number} [options.delayMs] - first fallback poll interval.
 * @param {number} [options.maxDelayMs] - fallback backoff ceiling.
 * @param {() => boolean} [options.isHidden] - suppresses feed handling while hidden.
 * @param {{setTimeout: Function, clearTimeout: Function}} [options.timers] - injectable timers.
 * @returns {{start: Function, stop: Function, deliver: Function, flush: Function}} controller.
 */
export function createDocumentChangeSync({
  request,
  subscribe,
  getTarget,
  onListRefresh,
  onDeleted,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  delayMs = DEFAULT_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
  isHidden = hiddenByDefault,
  timers = defaultTimers,
} = {}) {
  if (typeof request !== 'function') throw new TypeError('request must be a function');

  let started = false;
  let unsubscribe = null;
  let refreshTimer = null;
  let fallbackTimer = null;
  let delay = delayMs;
  let summariesSignature = null;
  let treeRevision = null;
  let summariesChanged = false;
  let needsSummaries = false;
  let needsTree = false;
  const pending = new Map();

  const target = () => {
    const active = getTarget?.();
    return active && typeof active === 'object' ? active : null;
  };

  const clear = handle => {
    if (handle !== null && handle !== undefined) timers.clearTimeout(handle);
  };

  const reloadActive = docId => {
    const active = target();
    if (!active || active.docId !== docId || typeof active.reload !== 'function') return;
    try {
      Promise.resolve(active.reload(docId)).catch(() => {});
    } catch {
      // A surface that cannot reload reports its own failure; sync stays silent.
    }
  };

  const reloadIfNewer = (docId, revision) => {
    if (!Number.isInteger(revision)) return;
    const active = target();
    if (!active || active.docId !== docId) return;
    const current = Number.isInteger(active.revisionRef?.current)
      ? active.revisionRef.current
      : Number.isInteger(active.revision) ? active.revision : -1;
    if (revision > current) reloadActive(docId);
  };

  const noteDeleted = docId => {
    const active = target();
    if (active && active.docId === docId) onDeleted?.(docId);
  };

  const refreshList = async () => {
    if (typeof onListRefresh !== 'function') return undefined;
    try {
      return await onListRefresh();
    } catch {
      return undefined;
    }
  };

  /**
   * Apply an authoritative list snapshot. Returns whether the list was usable,
   * so callers know whether per-event revisions are still needed.
   */
  const applyList = list => {
    if (!Array.isArray(list)) return false;
    const active = target();
    if (!active || !active.docId) return true;
    const row = list.find(item => item && item.id === active.docId);
    if (!row) {
      noteDeleted(active.docId);
      return true;
    }
    reloadIfNewer(active.docId, row.revision);
    return true;
  };

  const syncFromSummaries = async () => {
    let summaries;
    try {
      summaries = await request('getDocumentSummaries');
    } catch {
      return;
    }
    if (!Array.isArray(summaries)) return;
    const signature = JSON.stringify(summaries);
    if (signature !== summariesSignature) {
      summariesSignature = signature;
      summariesChanged = true;
    }
    const active = target();
    if (!active || !active.docId) return;
    const row = summaries.find(item => item && item.id === active.docId);
    if (!row) {
      noteDeleted(active.docId);
      return;
    }
    reloadIfNewer(active.docId, row.revision);
  };

  const syncTree = async () => {
    try {
      const snapshot = await request('getTreeSnapshot');
      if (!snapshot || !Number.isSafeInteger(snapshot.treeRevision)) return null;
      if (treeRevision !== snapshot.treeRevision || summariesChanged) {
        treeRevision = snapshot.treeRevision;
        summariesChanged = false;
        await refreshList(snapshot);
      }
      return snapshot;
    } catch { return null; }
  };

  const flush = async () => {
    if (!started) return;
    if (needsSummaries) {
      needsSummaries = false;
      pending.clear();
      await syncFromSummaries();
      await syncTree();
      return;
    }
    if (needsTree) {
      needsTree = false;
      const changes = [...pending.values()];
      pending.clear();
      const snapshot = await syncTree();
      const list = Array.isArray(snapshot?.documents) ? snapshot.documents : await refreshList();
      if (!applyList(list)) {
        for (const change of changes) {
          if (change.deleted) noteDeleted(change.documentId);
          else reloadIfNewer(change.documentId, change.revision);
        }
      }
      return;
    }
    if (pending.size === 0) return;
    const changes = [...pending.values()];
    pending.clear();
    const list = await refreshList();
    if (applyList(list)) return;
    for (const change of changes) {
      if (change.deleted) noteDeleted(change.documentId);
      else reloadIfNewer(change.documentId, change.revision);
    }
  };

  const scheduleFlush = () => {
    clear(refreshTimer);
    if (debounceMs <= 0) return flush().catch(() => {});
    return new Promise(resolve => {
      refreshTimer = timers.setTimeout(() => {
        refreshTimer = null;
        flush().catch(() => {});
        resolve();
      }, debounceMs);
    });
  };

  const deliver = event => {
    if (!started || !event || typeof event.type !== 'string') return undefined;
    if (isHidden()) return undefined;
    if (event.type === 'ready' || event.type === 'reset') needsSummaries = true;
    else if (event.type === 'tree.changed') needsTree = true;
    else if (event.type === 'changed' && event.documentId) pending.set(event.documentId, event);
    else return undefined;
    return scheduleFlush();
  };

  const scheduleFallback = () => {
    clear(fallbackTimer);
    fallbackTimer = timers.setTimeout(() => {
      fallbackTimer = null;
      if (!started) return;
      if (!isHidden()) { syncFromSummaries().catch(() => {}); syncTree().catch(() => {}); }
      delay = Math.min(delay * 2, maxDelayMs);
      if (started) scheduleFallback();
    }, delay);
  };

  const onVisibilityChange = () => {
    if (!started || isHidden()) return;
    syncFromSummaries().catch(() => {});
    syncTree().catch(() => {});
  };

  const start = () => {
    if (started) return;
    started = true;
    delay = delayMs;
    if (typeof subscribe === 'function') {
      try {
        unsubscribe = subscribe(deliver, status => {
          if (!started) return;
          if (status === 'connected') {
            clear(fallbackTimer);
            fallbackTimer = null;
            delay = delayMs;
          } else if (status === 'disconnected') {
            scheduleFallback();
          }
        }) || null;
      } catch {
        unsubscribe = null;
      }
    }
    if (typeof unsubscribe !== 'function') scheduleFallback();
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
  };

  const stop = () => {
    if (!started) return;
    started = false;
    try {
      unsubscribe?.();
    } catch {
      // The transport may already be closed with its page.
    }
    unsubscribe = null;
    clear(refreshTimer);
    clear(fallbackTimer);
    refreshTimer = null;
    fallbackTimer = null;
    pending.clear();
    needsSummaries = false;
    needsTree = false;
    summariesSignature = null;
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
  };

  return { start, stop, deliver, flush };
}
