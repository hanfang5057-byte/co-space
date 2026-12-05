import test from 'node:test';
import assert from 'node:assert/strict';
import { dismissPluginBehind, isPluginBehindDismissed, pluginBehindPair } from '../packages/review-ui/src/service-notice.js';
import { serviceCompatibilityState } from '../packages/review-ui/src/service-compatibility.js';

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

test('a compatible newer service is advisory, while protocol and data mismatches block the page', () => {
  assert.deepEqual(serviceCompatibilityState({ protocolBlocked: false, dataLayoutBlocked: false, pluginBehind: true }), {
    protocolBlocked: false, dataLayoutBlocked: false, blocked: false, pluginBehind: true,
  });
  assert.deepEqual(serviceCompatibilityState({ relation: 'incompatible-protocol', pluginBehind: true }), {
    protocolBlocked: true, dataLayoutBlocked: false, blocked: true, pluginBehind: false,
  });
  assert.deepEqual(serviceCompatibilityState({ relation: 'incompatible-data', pluginBehind: true }), {
    protocolBlocked: false, dataLayoutBlocked: true, blocked: true, pluginBehind: false,
  });
});
