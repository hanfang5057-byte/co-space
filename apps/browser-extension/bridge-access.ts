import { BRIDGE_PROTOCOL_MAX_SUPPORTED, BRIDGE_PROTOCOL_MIN_SUPPORTED } from './version.ts';

export type BuildKind = 'debug' | 'release';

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

/**
 * Read the Host's build kind. Hosts older than the build-kind handshake report
 * nothing and can only be release installations.
 */
export function hostBuildKind(value: unknown): BuildKind | null {
  if (value === null || typeof value !== 'object' || !('buildKind' in value)) return 'release';
  return value.buildKind === 'debug' || value.buildKind === 'release' ? value.buildKind : null;
}

/** A debug extension connects only to a debug Host; release connects only to release. */
export function compatibleBuildEnvironment(value: unknown, extensionKind: BuildKind): boolean {
  const hostKind = hostBuildKind(value);
  return hostKind !== null && hostKind === extensionKind;
}
