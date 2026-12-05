import test from 'node:test';
import assert from 'node:assert/strict';

test('restarting suspends only this window lease and resumes it afterward', async () => {
  const previous = { window: globalThis.window, document: globalThis.document, navigator: globalThis.navigator, fetch: globalThis.fetch };
  const actions = [];
  Object.defineProperty(globalThis, 'window', { value: { addEventListener() {} }, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'document', { value: { visibilityState: 'visible', addEventListener() {}, removeEventListener() {} }, configurable: true, writable: true });
  Object.defineProperty(globalThis, 'navigator', { value: {}, configurable: true, writable: true });
  globalThis.fetch = async (url, options) => {
    if (url === '/cospace-session') { actions.push(JSON.parse(options.body)); return { ok: true }; }
    return new Promise((_resolve, reject) => {
      if (options.signal.aborted) reject(new DOMException('aborted', 'AbortError'));
      else options.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    });
  };
  try {
    const { subscribeDocumentChanges, pauseDocumentChanges, resumeDocumentChanges } = await import('../packages/transport-http/client.js');
    const unsubscribe = subscribeDocumentChanges(() => {});
    await new Promise(resolve => setTimeout(resolve, 10));
    await pauseDocumentChanges();
    assert.deepEqual(actions.map(action => action.action), ['open', 'close']);
    assert.equal(actions[0].id, actions[1].id);
    assert.equal(actions[0].secret, actions[1].secret);
    resumeDocumentChanges();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.deepEqual(actions.map(action => action.action), ['open', 'close', 'open']);
    unsubscribe();
    await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(actions.at(-1).action, 'close');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
    }
  }
});
