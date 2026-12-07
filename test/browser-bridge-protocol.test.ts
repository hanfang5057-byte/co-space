import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BRIDGE_PROTOCOL_MAX_SUPPORTED,
  BRIDGE_PROTOCOL_MIN_SUPPORTED,
  BRIDGE_PROTOCOL_VERSION,
  negotiateBridgeProtocol,
} from '../apps/agent-co-space/native-host-config.ts';

test('bridge protocol accepts legacy single-version peers', () => {
  assert.deepEqual(
    negotiateBridgeProtocol({ min: BRIDGE_PROTOCOL_VERSION, max: BRIDGE_PROTOCOL_VERSION }),
    { protocolVersion: BRIDGE_PROTOCOL_VERSION },
  );
});

test('bridge protocol selects the newest shared version', () => {
  assert.deepEqual(negotiateBridgeProtocol({ min: 1, max: 3 }, { min: 2, max: 4 }), {
    protocolVersion: 3,
  });
});

test('bridge protocol identifies which side needs an update', () => {
  assert.deepEqual(negotiateBridgeProtocol({ min: 1, max: 1 }, { min: 2, max: 3 }), {
    errorCode: 'UPDATE_EXTENSION',
  });
  assert.deepEqual(negotiateBridgeProtocol({ min: 3, max: 4 }, { min: 1, max: 2 }), {
    errorCode: 'UPDATE_COMPANION',
  });
});

test('current extension and Companion protocol ranges include their current version', () => {
  assert.ok(BRIDGE_PROTOCOL_MIN_SUPPORTED <= BRIDGE_PROTOCOL_VERSION);
  assert.ok(BRIDGE_PROTOCOL_VERSION <= BRIDGE_PROTOCOL_MAX_SUPPORTED);
});
