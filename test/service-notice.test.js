import test from 'node:test';
import assert from 'node:assert/strict';
import { dismissPluginBehind, isPluginBehindDismissed, pluginBehindPair } from '../packages/review-ui/src/service-notice.js';

const memoryStorage = () => {
  const map = new Map();
  return { getItem: key => map.get(key) ?? null, setItem: (key, value) => map.set(key, value) };
};

test('a dismissed plugin-behind notice stays dismissed for the same version pair only', () => {
  const storage = memoryStorage();
  const pair = { version: '0.2.6', expectedVersion: '0.2.3' };
  const newer = { version: '0.2.7', expectedVersion: '0.2.3' };
  assert.equal(pluginBehindPair(pair), '0.2.6|0.2.3');
  assert.equal(isPluginBehindDismissed(storage, pair), false);
  assert.equal(dismissPluginBehind(storage, pair), true);
  assert.equal(isPluginBehindDismissed(storage, pair), true);
  assert.equal(isPluginBehindDismissed(storage, newer), false, 'a new service version must prompt again');
});

test('unavailable storage never breaks the page and reports no dismissal', () => {
  const denied = {
    getItem() { throw new Error('denied'); },
    setItem() { throw new Error('denied'); },
  };
  assert.equal(isPluginBehindDismissed(denied, { version: '1.0.0', expectedVersion: '0.9.0' }), false);
  assert.equal(dismissPluginBehind(denied, { version: '1.0.0', expectedVersion: '0.9.0' }), false);
  assert.equal(isPluginBehindDismissed(undefined, {}), false);
});
