import test from 'node:test';
import assert from 'node:assert/strict';
import { validateProtocolLayoutVersions } from '../scripts/verify-protocol-version.mjs';

test('protocol version may stay unchanged when the data layout is unchanged', () => {
  assert.doesNotThrow(() => validateProtocolLayoutVersions({ baseLayout: 5, baseProtocol: 6, currentLayout: 5, currentProtocol: 6 }));
});

test('protocol version may increment independently for RPC changes', () => {
  assert.doesNotThrow(() => validateProtocolLayoutVersions({ baseLayout: 5, baseProtocol: 6, currentLayout: 5, currentProtocol: 7 }));
});

test('data layout changes require a strictly higher protocol version', () => {
  assert.throws(() => validateProtocolLayoutVersions({ baseLayout: 5, baseProtocol: 6, currentLayout: 6, currentProtocol: 6 }), /requires increasing LOCAL_PROTOCOL_VERSION/);
  assert.doesNotThrow(() => validateProtocolLayoutVersions({ baseLayout: 5, baseProtocol: 6, currentLayout: 6, currentProtocol: 7 }));
});

test('neither protocol nor data layout versions may decrease', () => {
  assert.throws(() => validateProtocolLayoutVersions({ baseLayout: 5, baseProtocol: 6, currentLayout: 4, currentProtocol: 7 }), /DATA_LAYOUT_VERSION must not decrease/);
  assert.throws(() => validateProtocolLayoutVersions({ baseLayout: 5, baseProtocol: 6, currentLayout: 5, currentProtocol: 5 }), /LOCAL_PROTOCOL_VERSION must not decrease/);
});
