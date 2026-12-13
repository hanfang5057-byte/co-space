import { BRIDGE_PROTOCOL_MAX_SUPPORTED, BRIDGE_PROTOCOL_MIN_SUPPORTED } from './version.ts';

/** Only a host that explicitly confirms exclusive access may serve documents. */
export function hasExclusiveAccess(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === 'object' &&
    'exclusiveAccess' in value &&
    value.exclusiveAccess === true
  );
}

/** Read the Companion version from a reply that negotiated a supported protocol. */
export function compatibleCompanionVersion(value: unknown): string | null {
  if (
    value === null ||
    typeof value !== 'object' ||
    !('companionVersion' in value) ||
    typeof value.companionVersion !== 'string' ||
    !('negotiatedProtocolVersion' in value) ||
    typeof value.negotiatedProtocolVersion !== 'number'
  )
    return null;
  const protocol = value.negotiatedProtocolVersion;
  return protocol >= BRIDGE_PROTOCOL_MIN_SUPPORTED && protocol <= BRIDGE_PROTOCOL_MAX_SUPPORTED
    ? value.companionVersion
    : null;
}
