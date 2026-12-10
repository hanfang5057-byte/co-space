import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { hasExclusiveAccess } from '../apps/browser-extension/bridge-access.ts';

test('legacy, unavailable and malformed hosts cannot grant workspace access', () => {
  for (const value of [
    null,
    undefined,
    {},
    { protocolVersion: 1 },
    { exclusiveAccess: false },
    { exclusiveAccess: 'true' },
  ]) {
    assert.equal(hasExclusiveAccess(value), false);
  }
  assert.equal(hasExclusiveAccess({ exclusiveAccess: true }), true);
});
