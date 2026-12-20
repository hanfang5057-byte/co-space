import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BRIDGE_PROTOCOL_MAX_SUPPORTED,
  BRIDGE_PROTOCOL_MIN_SUPPORTED,
  BRIDGE_PROTOCOL_VERSION,
} from '../apps/browser-extension/version.ts';
import {
  compatibleBuildEnvironment,
  compatibleCompanionVersion,
  hostBuildKind,
} from '../apps/browser-extension/bridge-access.ts';
import { readCompanionBridgeProtocol } from '../scripts/lib/companion-bridge-protocol.mts';

test('extension protocol constants match the Rust Native Messaging Host', async () => {
  assert.deepEqual(
    {
      version: BRIDGE_PROTOCOL_VERSION,
      min: BRIDGE_PROTOCOL_MIN_SUPPORTED,
      max: BRIDGE_PROTOCOL_MAX_SUPPORTED,
    },
    await readCompanionBridgeProtocol(),
  );
});

test('extension accepts only a negotiated protocol in its supported range', () => {
  const companionVersion = '1.2.3';
  for (const negotiatedProtocolVersion of [
    BRIDGE_PROTOCOL_MIN_SUPPORTED,
    BRIDGE_PROTOCOL_MAX_SUPPORTED,
  ]) {
    assert.equal(
      compatibleCompanionVersion({ companionVersion, negotiatedProtocolVersion }),
      companionVersion,
    );
  }
  for (const negotiatedProtocolVersion of [
    BRIDGE_PROTOCOL_MIN_SUPPORTED - 1,
    BRIDGE_PROTOCOL_MAX_SUPPORTED + 1,
  ]) {
    assert.equal(compatibleCompanionVersion({ companionVersion, negotiatedProtocolVersion }), null);
  }
});

test('debug and release builds only accept a matching Host build kind', () => {
  assert.equal(hostBuildKind({}), 'release');
  assert.equal(hostBuildKind({ buildKind: 'debug' }), 'debug');
  assert.equal(hostBuildKind({ buildKind: 'release' }), 'release');
  assert.equal(hostBuildKind({ buildKind: 'other' }), null);
  assert.equal(compatibleBuildEnvironment({ buildKind: 'debug' }, 'debug'), true);
  assert.equal(compatibleBuildEnvironment({ buildKind: 'release' }, 'release'), true);
  assert.equal(compatibleBuildEnvironment({ buildKind: 'debug' }, 'release'), false);
  assert.equal(compatibleBuildEnvironment({ buildKind: 'release' }, 'debug'), false);
  assert.equal(compatibleBuildEnvironment({}, 'debug'), false);
});
