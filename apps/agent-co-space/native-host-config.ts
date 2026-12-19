// Shared with the browser extension's Native Messaging connection.
export const NATIVE_HOST_NAME = 'com.cospace.review_bridge';
/** Debug builds use a separate host name so they never reach the release Host. */
export const DEBUG_NATIVE_HOST_NAME = 'com.cospace.review_bridge.dev';
export const MCP_STATUS_METHOD = 'cospace.runtime_status';

/** Select the Native Messaging host name for the extension build flavor. */
export function nativeHostNameFor(debug: boolean): string {
  return debug ? DEBUG_NATIVE_HOST_NAME : NATIVE_HOST_NAME;
}
export const COMPANION_UPDATE_MANIFEST_URL =
  'https://hanfang5057-byte.github.io/co-space/install/latest.json';
export const BRIDGE_PROTOCOL_VERSION = 1;
export const BRIDGE_PROTOCOL_MIN_SUPPORTED = 1;
export const BRIDGE_PROTOCOL_MAX_SUPPORTED = 1;

export interface BridgeProtocolRange {
  min: number;
  max: number;
}

/** Selects the newest protocol supported by both peers, including legacy single-version peers. */
export function negotiateBridgeProtocol(
  extension: BridgeProtocolRange,
  companion: BridgeProtocolRange = {
    min: BRIDGE_PROTOCOL_MIN_SUPPORTED,
    max: BRIDGE_PROTOCOL_MAX_SUPPORTED,
  },
): { protocolVersion: number } | { errorCode: 'UPDATE_EXTENSION' | 'UPDATE_COMPANION' } {
  const min = Math.max(extension.min, companion.min);
  const max = Math.min(extension.max, companion.max);
  if (min <= max) return { protocolVersion: max };
  return extension.max < companion.min
    ? { errorCode: 'UPDATE_EXTENSION' }
    : { errorCode: 'UPDATE_COMPANION' };
}
export const NATIVE_HOST_REQUEST_ID_PATTERN =
  /^(?:[0-9A-Za-z]{16}|[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})$/i;
