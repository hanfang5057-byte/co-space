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

interface Summary {
  id: string;
  revision?: number;
}
interface TreeSnapshot {
  treeRevision: number;
  documents: Summary[];
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const parseSummary = (value: unknown): Summary | null => {
  if (!isRecord(value) || typeof value.id !== 'string' || value.id.length === 0) return null;
  if (
    value.revision !== undefined &&
    (typeof value.revision !== 'number' ||
      !Number.isSafeInteger(value.revision) ||
      value.revision < 0)
  )
    return null;
  return {
    id: value.id,
    ...(typeof value.revision === 'number' ? { revision: value.revision } : {}),
  };
};
const parseSummaries = (value: unknown): Summary[] | null => {
  if (!Array.isArray(value)) return null;
  const rows: Summary[] = [];
  for (const item of value as unknown[]) {
    const summary = parseSummary(item);
    if (!summary) return null;
    rows.push(summary);
  }
  return rows;
};
const parseTreeSnapshot = (value: unknown): TreeSnapshot | null => {
  if (
    !isRecord(value) ||
    typeof value.treeRevision !== 'number' ||
    !Number.isSafeInteger(value.treeRevision) ||
    value.treeRevision < 0
  )
    return null;
  const documents = parseSummaries(value.documents);
  return documents ? { treeRevision: value.treeRevision, documents } : null;
};
export type Request = (method: string, args?: Record<string, unknown>) => Promise<unknown>;
/**
 * One recovery attempt that failed while synchronising a surface.
 *
 * Sync failures never block the UI, so without a report they are invisible: a
 * rejected call used to be swallowed here and the surface simply stopped
 * updating. Hosts should translate this into a diagnostics event.
 */
export interface ChangeSyncFailure {
  /** Review API method the attempt needed, or `readDocument` for a surface reload. */
  operation: string;
  /** Original failure; callers must map it to a safe code before recording it. */
  error: unknown;
}
type Target = {
  docId: string | null;
  revision: number | null;
  revisionRef?: { current: number | null };
  reload?: (docId: string) => unknown;
} | null;
type Change = Extract<
  import('../../adapter-contract/src/index.ts').ReviewChangeEvent,
  { type: 'changed' }
>;
interface TimerSet {
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}
interface Options {
  request: Request;
  subscribe?: (
    listener: (event: import('../../adapter-contract/src/index.ts').ReviewChangeEvent) => void,
    onStatus?: (status: string) => void,
  ) => () => void;
  getTarget: () => Target;
  onListRefresh?: (snapshot?: TreeSnapshot) => Promise<Summary[] | void>;
  onDeleted?: (docId: string) => void;
  /** Receives recovery attempts that failed; reporting is best effort. */
  onFailure?: (failure: ChangeSyncFailure) => void;
  debounceMs?: number;
  delayMs?: number;
  maxDelayMs?: number;
  isHidden?: () => boolean;
  /** Deliver pushed changes in the background while keeping fallback polling paused. */
  receiveWhileHidden?: boolean;
  timers?: TimerSet;
}

function hiddenByDefault() {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

const defaultTimers = {
  setTimeout: (callback: () => void, ms: number) => setTimeout(callback, ms),
  clearTimeout: (handle: ReturnType<typeof setTimeout>) => clearTimeout(handle),
};

/**
 * Build one change-sync controller.
 * @param {object} options - callbacks and timing policy.
 * @param {(method: string, args?: object) => Promise<unknown>} options.request - host API call.
 * @param {((listener: Function, onStatus?: Function) => Function)|undefined} options.subscribe - change feed; omitted means poll only.
 * @param {() => ({docId: string|null, revision: number|null, reload?: Function}|null)} options.getTarget - active document snapshot.
 * @param {(() => Promise<Array<object>|void>)|undefined} options.onListRefresh - surface list refresh; its result is authoritative when it returns an array.
 * @param {((docId: string) => void)|undefined} options.onDeleted - active document disappeared.
 * @param {((failure: {operation: string, error: unknown}) => void)|undefined} options.onFailure - receives recovery attempts that failed.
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
  onFailure,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  delayMs = DEFAULT_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
  isHidden = hiddenByDefault,
  receiveWhileHidden = false,
  timers = defaultTimers,
}: Options) {
  if (typeof request !== 'function') throw new TypeError('request must be a function');

  let started = false;
  let subscriptionStatusReported = false;
  let unsubscribe: (() => void) | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let fallbackTimer: ReturnType<typeof setTimeout> | null = null;
  let delay = delayMs;
  let summariesSignature: string | null = null;
  let treeRevision: number | null = null;
  let summariesChanged = false;
  let needsSummaries = false;
  let needsTree = false;
  const pending = new Map<string, Change>();

  const target = (): Exclude<Target, null> | null => {
    const active = getTarget?.();
    return active && typeof active === 'object' ? active : null;
  };

  const clear = (handle: ReturnType<typeof setTimeout> | null) => {
    if (handle !== null && handle !== undefined) timers.clearTimeout(handle);
  };

  const reportFailure = (operation: string, error: unknown) => {
    try {
      onFailure?.({ operation, error });
    } catch {
      // A reporter that throws must not break synchronisation.
    }
  };

  const reloadActive = (docId: string) => {
    const active = target();
    if (!active || active.docId !== docId || typeof active.reload !== 'function') return;
    try {
      Promise.resolve(active.reload(docId)).catch((error: unknown) =>
        reportFailure('readDocument', error),
      );
    } catch (error: unknown) {
      // Reload failures never reach the user, so they are reported and dropped.
      reportFailure('readDocument', error);
    }
  };

  const reloadIfNewer = (docId: string, revision: number | undefined) => {
    if (typeof revision !== 'number' || !Number.isInteger(revision)) return;
    const active = target();
    if (!active || active.docId !== docId) return;
    const current =
      typeof active.revisionRef?.current === 'number' &&
      Number.isInteger(active.revisionRef.current)
        ? active.revisionRef.current
        : typeof active.revision === 'number' && Number.isInteger(active.revision)
          ? active.revision
          : -1;
    if (revision > current) reloadActive(docId);
  };

  const noteDeleted = (docId: string) => {
    const active = target();
    if (active && active.docId === docId) onDeleted?.(docId);
  };

  const refreshList = async (snapshot?: TreeSnapshot) => {
    if (typeof onListRefresh !== 'function') return undefined;
    try {
      return await onListRefresh(snapshot);
    } catch (error: unknown) {
      // Every current surface refreshes its list from the tree snapshot.
      reportFailure('getTreeSnapshot', error);
      return undefined;
    }
  };

  /**
   * Apply an authoritative list snapshot. Returns whether the list was usable,
   * so callers know whether per-event revisions are still needed.
   */
  const applyList = (list: Summary[] | void | undefined) => {
    const rows = parseSummaries(list);
    if (!rows) return false;
    const active = target();
    if (!active || !active.docId) return true;
    const row = rows.find((item) => item.id === active.docId);
    if (!row) {
      noteDeleted(active.docId);
      return true;
    }
    reloadIfNewer(active.docId, row.revision);
    return true;
  };

  const syncFromSummaries = async () => {
    let summaries: unknown;
    try {
      // These two methods take no arguments, but the shared Review API contract
      // still requires an argument object; passing `undefined` is rejected as
      // INVALID_INPUT before the host ever sees the call.
      summaries = await request('getDocumentSummaries', {});
    } catch (error: unknown) {
      reportFailure('getDocumentSummaries', error);
      return;
    }
    const summaryRows = parseSummaries(summaries);
    if (!summaryRows) return;
    const signature = JSON.stringify(summaryRows);
    if (signature !== summariesSignature) {
      summariesSignature = signature;
      summariesChanged = true;
    }
    const active = target();
    if (!active || !active.docId) return;
    const row = summaryRows.find((item) => item && item.id === active.docId);
    if (!row) {
      noteDeleted(active.docId);
      return;
    }
    reloadIfNewer(active.docId, row.revision);
  };

  const syncTree = async () => {
    try {
      const result = await request('getTreeSnapshot', {});
      const snapshot = parseTreeSnapshot(result);
      if (!snapshot) return null;
      if (treeRevision !== snapshot.treeRevision || summariesChanged) {
        treeRevision = snapshot.treeRevision;
        summariesChanged = false;
        await refreshList(snapshot);
      }
      return snapshot;
    } catch (error: unknown) {
      reportFailure('getTreeSnapshot', error);
      return null;
    }
  };

  const flush = async (): Promise<void> => {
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
    return new Promise<void>((resolve) => {
      refreshTimer = timers.setTimeout(() => {
        refreshTimer = null;
        flush().catch(() => {});
        resolve();
      }, debounceMs);
    });
  };

  const deliver = (event: import('../../adapter-contract/src/index.ts').ReviewChangeEvent) => {
    if (!started || !event || typeof event.type !== 'string') return undefined;
    if (isHidden() && !receiveWhileHidden) return undefined;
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
      if (!isHidden()) {
        syncFromSummaries().catch(() => {});
        syncTree().catch(() => {});
      }
      // A subscription without status callbacks is best-effort rather than a
      // confirmed stream. Keep its recovery interval bounded and predictable;
      // only transports that report disconnects use exponential backoff.
      delay =
        typeof subscribe === 'function' && !subscriptionStatusReported
          ? delayMs
          : Math.min(delay * 2, maxDelayMs);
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
    subscriptionStatusReported = false;
    delay = delayMs;
    let subscriptionConnected = false;
    if (typeof subscribe === 'function') {
      try {
        unsubscribe =
          subscribe(deliver, (status) => {
            if (!started) return;
            subscriptionStatusReported = true;
            if (status === 'connected') {
              subscriptionConnected = true;
              clear(fallbackTimer);
              fallbackTimer = null;
              delay = delayMs;
            } else if (status === 'disconnected') {
              subscriptionConnected = false;
              scheduleFallback();
            }
          }) || null;
      } catch {
        unsubscribe = null;
      }
    }
    // A teardown function only proves that a listener was registered. It does
    // not prove that the transport can deliver every event or recover missed
    // events (the browser extension uses one-way runtime messages), so keep a
    // snapshot poll until the adapter explicitly reports a live connection.
    if (!subscriptionConnected) scheduleFallback();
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
