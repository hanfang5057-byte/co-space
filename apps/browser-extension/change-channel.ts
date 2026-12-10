/**
 * Page side of the extension's document change feed.
 *
 * The service worker only broadcasts changes one way: a runtime message can be
 * missed while the page is starting up, there is no cursor to replay from, and
 * nothing tells the page whether its listener is actually live. The shared
 * change controller therefore treats an unconfirmed listener as "not connected"
 * and keeps a snapshot poll as its catch-up path.
 *
 * This module confirms the channel with one round trip to the service worker and
 * reports the result, so the controller can drop that poll while the channel is
 * known to be live and restore it when the worker stops answering. The service
 * worker is the only writer of extension documents, so a live worker can always
 * deliver a broadcast: confirmation is enough, and no replay buffer is needed.
 */
export type ChangeChannelState = 'connecting' | 'connected' | 'disconnected';

export interface ChangeChannelOptions {
  /** Receive one change event exactly as the service worker published it. */
  onEvent: (event: unknown) => void;
  /** Receive channel state transitions; the initial `connecting` is reported once. */
  onStatus?: (state: ChangeChannelState) => void;
  /** Runtime message sender; defaults to `chrome.runtime.sendMessage`. */
  send?: (message: unknown) => Promise<unknown>;
  /** Register the runtime message listener; defaults to `chrome.runtime.onMessage`. */
  listen?: (listener: (message: unknown) => void) => () => void;
  /** Register a "page became visible" handler; defaults to `document.visibilitychange`. */
  onVisible?: (listener: () => void) => () => void;
  /** First confirmation retry delay; doubles up to `maxRetryMs`. */
  retryMs?: number;
  /** Confirmation retry ceiling. */
  maxRetryMs?: number;
  /** Injectable timers for tests. */
  timers?: {
    setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
    clearTimeout(handle: ReturnType<typeof setTimeout>): void;
  };
}

const defaultRetryMs = 2_000;
const defaultMaxRetryMs = 30_000;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

/**
 * Subscribe to extension document changes and report whether the channel is live.
 * @param {ChangeChannelOptions} options - event/status sinks and host bindings.
 * @returns {() => void} teardown for the listener, retry timer and visibility handler.
 */
export function subscribeExtensionChanges({
  onEvent,
  onStatus,
  send = (message) => chrome.runtime.sendMessage(message),
  listen = (listener) => {
    chrome.runtime.onMessage.addListener(listener);
    return () => chrome.runtime.onMessage.removeListener(listener);
  },
  onVisible = (listener) => {
    const handler = () => {
      if (document.visibilityState === 'visible') listener();
    };
    document.addEventListener('visibilitychange', handler);
    return () => document.removeEventListener('visibilitychange', handler);
  },
  retryMs = defaultRetryMs,
  maxRetryMs = defaultMaxRetryMs,
  timers = {
    setTimeout: (callback, ms) => setTimeout(callback, ms),
    clearTimeout: (handle) => clearTimeout(handle),
  },
}: ChangeChannelOptions): () => void {
  let state: ChangeChannelState | null = null;
  let delay = retryMs;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let attempt = 0;
  let stopped = false;

  const report = (next: ChangeChannelState) => {
    if (state === next) return;
    state = next;
    try {
      onStatus?.(next);
    } catch {
      // A host that cannot record state must not break delivery.
    }
  };

  const clearRetry = () => {
    if (retryTimer === null) return;
    timers.clearTimeout(retryTimer);
    retryTimer = null;
  };

  const scheduleRetry = () => {
    clearRetry();
    if (stopped) return;
    retryTimer = timers.setTimeout(() => {
      retryTimer = null;
      void confirm();
    }, delay);
    delay = Math.min(delay * 2, maxRetryMs);
  };

  /**
   * Ask the service worker to answer once. A worker that answers owns the same
   * runtime message channel it broadcasts on, so its reply confirms delivery.
   */
  const confirm = async (): Promise<void> => {
    if (stopped) return;
    const current = ++attempt;
    let connected = false;
    try {
      const response = await send({ type: 'change-feed-ping' });
      connected = isRecord(response) && response.ok === true && isRecord(response.result);
    } catch {
      // A missing or reloaded worker rejects instead of answering.
    }
    // A newer confirmation (for example from the page becoming visible again)
    // supersedes this one so a late reply cannot flap the reported state.
    if (stopped || current !== attempt) return;
    if (!connected) {
      report('disconnected');
      scheduleRetry();
      return;
    }
    clearRetry();
    delay = retryMs;
    report('connected');
  };

  const receive = (message: unknown) => {
    if (!isRecord(message) || message.type !== 'review-change' || !('event' in message)) return;
    try {
      onEvent(message.event);
    } catch {
      // Validation failures belong to the caller; one bad event must not stop the feed.
    }
  };

  report('connecting');
  const stopListening = listen(receive);
  const stopWatchingVisibility = onVisible(() => void confirm());
  void confirm();

  return () => {
    stopped = true;
    clearRetry();
    try {
      stopListening();
    } catch {
      // The extension context may already be gone with its page.
    }
    try {
      stopWatchingVisibility();
    } catch {
      // Same as above: teardown is best effort during unload.
    }
  };
}
