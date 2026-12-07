// Shared with the browser extension's Native Messaging connection.
export const NATIVE_HOST_NAME = 'com.cospace.review_bridge';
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
