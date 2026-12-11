import { compareCompanionVersions } from './companion-version.ts';

/** Validated, path-free update state received from the local Companion. */
export interface CompanionUpdateStatus {
  managementProtocolVersion: 1;
  currentVersion: string;
  capabilities: string[];
  check: {
    currentVersion: string;
    state: 'checking' | 'available' | 'up_to_date' | 'current_newer' | 'unavailable';
    latestVersion?: string;
    errorCode?: string;
  };
  operation: {
    schemaVersion: 1;
    operationId: string;
    version: string;
    phase:
      | 'available'
      | 'downloading'
      | 'verifying'
      | 'staged'
      | 'waiting_for_agents'
      | 'switching'
      | 'reconnecting'
      | 'succeeded'
      | 'failed'
      | 'rollback'
      | 'retryable';
    errorCode?: string;
  } | null;
}

const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const validVersion = (value: string): boolean =>
  versionPattern.test(value) &&
  value.split('.').every((part) => Number.isSafeInteger(Number(part)));
const idPattern = /^[A-Za-z0-9]{16}$/;
const errorPattern = /^[A-Z_]{1,64}$/;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function checkState(value: unknown): value is CompanionUpdateStatus['check']['state'] {
  return (
    value === 'checking' ||
    value === 'available' ||
    value === 'up_to_date' ||
    value === 'current_newer' ||
    value === 'unavailable'
  );
}

function operationPhase(
  value: unknown,
): value is NonNullable<CompanionUpdateStatus['operation']>['phase'] {
  return (
    value === 'available' ||
    value === 'downloading' ||
    value === 'verifying' ||
    value === 'staged' ||
    value === 'waiting_for_agents' ||
    value === 'switching' ||
    value === 'reconnecting' ||
    value === 'succeeded' ||
    value === 'failed' ||
    value === 'rollback' ||
    value === 'retryable'
  );
}

/** Validate a management response before it drives extension actions or UI. */
export function parseCompanionUpdateStatus(value: unknown): CompanionUpdateStatus | null {
  if (
    !record(value) ||
    value.managementProtocolVersion !== 1 ||
    typeof value.currentVersion !== 'string' ||
    !validVersion(value.currentVersion) ||
    !Array.isArray(value.capabilities) ||
    !value.capabilities.every((item: unknown) => typeof item === 'string' && item.length <= 32) ||
    !record(value.check) ||
    !checkState(value.check.state)
  )
    return null;
  const check = value.check;
  if (!checkState(check.state)) return null;
  if (
    check.currentVersion !== value.currentVersion ||
    (check.latestVersion !== undefined &&
      (typeof check.latestVersion !== 'string' || !validVersion(check.latestVersion))) ||
    (check.errorCode !== undefined &&
      (typeof check.errorCode !== 'string' || !errorPattern.test(check.errorCode))) ||
    (check.state === 'available' && typeof check.latestVersion !== 'string')
  )
    return null;
  if (check.state === 'up_to_date' && check.latestVersion !== value.currentVersion) return null;
  if (
    check.state === 'available' &&
    typeof check.latestVersion === 'string' &&
    compareCompanionVersions(check.latestVersion, value.currentVersion) !== 1
  )
    return null;
  let operation: CompanionUpdateStatus['operation'] = null;
  if (value.operation !== null) {
    const item = value.operation;
    if (
      !record(item) ||
      item.schemaVersion !== 1 ||
      typeof item.operationId !== 'string' ||
      !idPattern.test(item.operationId) ||
      typeof item.version !== 'string' ||
      !validVersion(item.version) ||
      !operationPhase(item.phase) ||
      (item.errorCode !== undefined &&
        item.errorCode !== null &&
        (typeof item.errorCode !== 'string' || !errorPattern.test(item.errorCode)))
    )
      return null;
    operation = {
      schemaVersion: 1,
      operationId: item.operationId,
      version: item.version,
      phase: item.phase,
      ...(typeof item.errorCode === 'string' ? { errorCode: item.errorCode } : {}),
    };
  }
  return {
    managementProtocolVersion: 1,
    currentVersion: value.currentVersion,
    capabilities: value.capabilities.filter((item): item is string => typeof item === 'string'),
    check: {
      currentVersion: value.currentVersion,
      state: check.state,
      ...(typeof check.latestVersion === 'string' ? { latestVersion: check.latestVersion } : {}),
      ...(typeof check.errorCode === 'string' ? { errorCode: check.errorCode } : {}),
    },
    operation,
  };
}

/** Validate the acknowledgement of a user-triggered update. */
export function parseCompanionUpdateStart(
  value: unknown,
): { operationId: string; state: NonNullable<CompanionUpdateStatus['operation']>['phase'] } | null {
  if (
    !record(value) ||
    typeof value.operationId !== 'string' ||
    !idPattern.test(value.operationId) ||
    !operationPhase(value.state)
  )
    return null;
  return { operationId: value.operationId, state: value.state };
}
