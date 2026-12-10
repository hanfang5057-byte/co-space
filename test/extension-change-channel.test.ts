import test from 'node:test';
import assert from 'node:assert/strict';
import { subscribeExtensionChanges } from '../apps/browser-extension/change-channel.ts';
import type { ChangeChannelState } from '../apps/browser-extension/change-channel.ts';

const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

/** Minimal stand-in for the extension service worker's runtime message channel. */
function createWorker({ answering = true }: { answering?: boolean } = {}) {
  const listeners = new Set<(message: unknown) => void>();
  let alive = answering;
  let pings = 0;
  return {
    send: async (message: unknown) => {
      if ((message as { type?: string }).type !== 'change-feed-ping')
        return { ok: true, result: null };
      pings += 1;
      if (!alive) throw new Error('Could not establish connection. Receiving end does not exist.');
      return { ok: true, result: { connected: true } };
    },
    listen: (listener: (message: unknown) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    broadcast: (event: unknown) => {
      for (const listener of [...listeners]) listener({ type: 'review-change', event });
    },
    sendOther: (message: unknown) => {
      for (const listener of [...listeners]) listener(message);
    },
    setAnswering: (value: boolean) => {
      alive = value;
    },
    get pings() {
      return pings;
    },
    get listenerCount() {
      return listeners.size;
    },
  };
}

type Channel = ReturnType<typeof createWorker>;

function subscribe(
  worker: Channel,
  sink: { events?: unknown[]; states?: ChangeChannelState[] },
  retryMs = 5,
) {
  return subscribeExtensionChanges({
    onEvent: (event) => sink.events?.push(event),
    onStatus: (state) => sink.states?.push(state),
    send: worker.send,
    listen: worker.listen,
    onVisible: () => () => {},
    retryMs,
    maxRetryMs: retryMs,
  });
}

test('a live worker is confirmed once and its changes reach the page', async () => {
  const worker = createWorker();
  const events: unknown[] = [];
  const states: ChangeChannelState[] = [];
  const stop = subscribe(worker, { events, states });
  try {
    await settle(10);

    assert.deepEqual(
      states,
      ['connecting', 'connected'],
      'the channel must confirm delivery before reporting a live connection',
    );
    assert.equal(worker.pings, 1, 'one round trip is enough to confirm the worker');
    assert.equal(worker.listenerCount, 1);

    worker.broadcast({ type: 'changed', documentId: 'doc-1', revision: 3 });
    assert.deepEqual(events, [{ type: 'changed', documentId: 'doc-1', revision: 3 }]);

    worker.sendOther({ type: 'bridge-state', connected: true });
    assert.equal(events.length, 1, 'only review-change messages are document changes');
  } finally {
    stop();
  }
  assert.equal(worker.listenerCount, 0, 'teardown must release the runtime listener');
});

test('an absent worker is reported and recovered without the user reloading', async () => {
  const worker = createWorker({ answering: false });
  const states: ChangeChannelState[] = [];
  const stop = subscribe(worker, { states });
  let attemptsAtStop = 0;
  try {
    await settle(30);

    assert.deepEqual(states, ['connecting', 'disconnected']);
    assert.ok(worker.pings >= 2, 'a disconnected channel must keep retrying');

    worker.setAnswering(true);
    await settle(40);
    assert.equal(
      states.at(-1),
      'connected',
      'a recovered worker must report a live connection again',
    );
  } finally {
    stop();
    attemptsAtStop = worker.pings;
  }
  await settle(30);
  assert.equal(worker.pings, attemptsAtStop, 'teardown must stop the retry loop');
});

test('a worker that answers without a result envelope is not treated as connected', async () => {
  const states: ChangeChannelState[] = [];
  const stop = subscribeExtensionChanges({
    onEvent: () => {},
    onStatus: (state) => states.push(state),
    send: async () => ({ ok: true }),
    listen: () => () => {},
    onVisible: () => () => {},
    retryMs: 5,
    maxRetryMs: 5,
  });
  try {
    await settle(15);
    assert.deepEqual(states, ['connecting', 'disconnected']);
  } finally {
    stop();
  }
});

test('becoming visible re-confirms the worker instead of trusting a stale connection', async () => {
  const worker = createWorker();
  const states: ChangeChannelState[] = [];
  const visibleHandlers: Array<() => void> = [];
  let watchingVisibility = false;
  // Slow retries keep the assertions about ping counts unambiguous.
  const stop = subscribeExtensionChanges({
    onEvent: () => {},
    onStatus: (state) => states.push(state),
    send: worker.send,
    listen: worker.listen,
    onVisible: (listener) => {
      visibleHandlers.push(listener);
      watchingVisibility = true;
      return () => {
        watchingVisibility = false;
      };
    },
    retryMs: 500,
    maxRetryMs: 1000,
  });
  try {
    await settle(10);
    assert.equal(worker.pings, 1);

    worker.setAnswering(false);
    visibleHandlers.at(-1)?.();
    await settle(10);
    assert.equal(
      worker.pings,
      2,
      'a visible page must re-confirm after the worker may have restarted',
    );
    assert.equal(states.at(-1), 'disconnected');
  } finally {
    stop();
  }
  assert.equal(watchingVisibility, false, 'teardown must release the visibility handler');
});
