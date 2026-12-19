import { isCoSpaceId } from '@cospace/id';

// Closed vocabulary: neither values from a request nor exception objects are serialized wholesale.
const events = new Set([
  'service.start',
  'service.ready',
  'service.stop',
  'service.failure',
  'service.reused',
  'service.skew',
  'service.release',
  'service.retire',
  'service.preflight',
  'service.upgrade.deferred',
  'service.layout.migration_required',
  'service.layout.migrated',
  'service.downgrade',
  'service.stop.rejected',
  'plugin.ready',
  'plugin.stop',
  'space.open',
  'space.blocked',
  'space.close',
  'database.open',
  'database.failure',
  'database.migration.start',
  'database.migration.complete',
  'database.migration.failure',
  'database.backup.start',
  'database.backup.complete',
  'database.backup.failure',
  'database.transaction.failure',
  'request.complete',
  'request.failure',
  'stream.open',
  'stream.close',
  'stream.reset',
  'stream.state',
  'mcp.heartbeat.failure',
  'mcp.heartbeat.recovered',
  'mcp.skill.failure',
  'ui.editor.failure',
  'sync.failure',
  'diagnostics.dropped',
  'profile.home',
]);
const components = new Set([
  'daemon',
  'manager',
  'database',
  'http',
  'mcp',
  'sse',
  'editor',
  'dsh',
  'browser',
]);
const hosts = new Set(['local', 'dsh', 'browser', 'browser-extension']);
const faultDomains = new Set(['core', 'edge', 'external', 'unknown']);
const outcomes = new Set([
  'success',
  'failure',
  'rejected',
  'reset',
  'connecting',
  'connected',
  'disconnected',
  'idle',
]);
const phases = new Set([
  'request-send',
  'response-error',
  'decide-read',
  'decide-write',
  'decide-snapshot',
  'message-handler',
]);
const operations = new Set([
  'listSpaces',
  'listDocuments',
  'getTreeSnapshot',
  'createFolder',
  'moveNode',
  'deleteFolder',
  'renameFolder',
  'getDocumentSummaries',
  'createDocument',
  'readDocument',
  'readCollaboration',
  'readInstructions',
  'saveInstructions',
  'deleteDocument',
  'decide',
  'updateDocument',
  'updateContent',
  'listComments',
  'createComment',
  'deleteComment',
  'getUser',
  'sendComments',
  'propose',
  'proposeWithComment',
  'proposeBatch',
  'listSuggestions',
  'space_document_create',
  'space_document_read',
  'space_document_find',
  'space_folder_list',
  'space_comment_list',
  'space_suggest',
  'space_suggestion_list',
  'space_suggest_batch',
  'other',
]);
const safeCodes = new Set([
  'INTERNAL_ERROR',
  'INVALID_RESPONSE',
  'INVALID_CURSOR',
  'REQUEST_TOO_LARGE',
  'RESULT_TOO_LARGE',
  'EXTENSION_OFFLINE',
  'BRIDGE_PROTOCOL_MISMATCH',
  'ENVIRONMENT_MISMATCH',
  'UPDATE_EXTENSION',
  'UPDATE_COMPANION',
  'SERVICE_DRAINING',
  'EXTENSION_OPERATION_FAILED',
  'INVALID_INPUT',
  'FORBIDDEN',
  'UNAUTHORIZED',
  'UNAVAILABLE',
  'REQUEST_FAILED',
  'NETWORK_UNAVAILABLE',
  'PORT_IN_USE',
  'LIMIT_EXCEEDED',
  'METHOD_NOT_FOUND',
  'DATA_LAYOUT_MISMATCH',
  'DATA_MIGRATION_INVALID',
  'UNSUPPORTED_SCHEMA',
  'LOCAL_SERVER_RUNTIME_MISSING',
  'LOCAL_SERVER_START_TIMEOUT',
  'LOCAL_SERVER_UNAVAILABLE',
  'LOCAL_SERVER_PROTOCOL_MISMATCH',
  'LOCAL_SERVER_VERSION_MISMATCH',
  'LOCAL_SERVER_BUILD_MISMATCH',
  'PLUGIN_UPGRADE_REQUIRED',
  'DATA_LAYOUT_MIGRATION_REQUIRED',
  'SERVICE_RESTART_CONFLICT',
  'HOST_OUTDATED',
  'RUNTIME_ASSETS_INVALID',
  'RUNTIME_INTEGRITY_FAILED',
  'RUNTIME_INSTALL_CONFLICT',
  'SERVICE_STATE_UNCERTAIN',
  'SERVICE_ALREADY_RUNNING',
  'SERVICE_STOPPING',
  'ACTIVE_MCP_CLIENTS',
  'CONFLICT',
  'VERSION_CONFLICT',
  'TREE_CONFLICT',
  'OPERATION_ID_CONFLICT',
  'OPERATION_EXPIRED',
  'DECISION_CONFLICT',
  'DOCUMENT_NOT_FOUND',
  'DOCUMENT_EXISTS',
  'FOLDER_NOT_FOUND',
  'FOLDER_AMBIGUOUS',
  'FOLDER_NOT_EMPTY',
  'ANCHOR_STALE',
  'BACKUP_INTEGRITY',
  'INVALID_RANGE',
  'OVERLAPPING_SUGGESTION',
  'EDIT_REQUIRES_UNANNOTATED_DOCUMENT',
  'COMMENT_ALREADY_PROCESSED',
  'COMMENT_BUSY',
  'COMMENT_NOT_FOUND',
  'COMMENT_NOT_SENDABLE',
  'SEND_CONFLICT',
  'SEND_NOT_FOUND',
  'SESSION_UNAVAILABLE',
  'SUGGESTION_NOT_FOUND',
  'LOCAL_SERVER_REQUEST_FAILED',
  'LOCAL_SERVER_SESSION_FAILED',
  'IO_ERROR',
  'PERMISSION_DENIED',
  'STORAGE_FULL',
  'ALREADY_EXISTS',
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
]);
const coreCodes = new Set([
  'INVALID_INPUT',
  'DATA_LAYOUT_MISMATCH',
  'DATA_MIGRATION_INVALID',
  'UNSUPPORTED_SCHEMA',
  'DATA_LAYOUT_MIGRATION_REQUIRED',
  'CONFLICT',
  'VERSION_CONFLICT',
  'TREE_CONFLICT',
  'OPERATION_ID_CONFLICT',
  'OPERATION_EXPIRED',
  'DECISION_CONFLICT',
  'DOCUMENT_NOT_FOUND',
  'DOCUMENT_EXISTS',
  'FOLDER_NOT_FOUND',
  'FOLDER_AMBIGUOUS',
  'FOLDER_NOT_EMPTY',
  'ANCHOR_STALE',
  'BACKUP_INTEGRITY',
  'INVALID_RANGE',
  'OVERLAPPING_SUGGESTION',
  'EDIT_REQUIRES_UNANNOTATED_DOCUMENT',
  'COMMENT_ALREADY_PROCESSED',
  'COMMENT_BUSY',
  'COMMENT_NOT_FOUND',
  'COMMENT_NOT_SENDABLE',
  'SEND_CONFLICT',
  'SEND_NOT_FOUND',
  'SUGGESTION_NOT_FOUND',
]);
const externalCodes = new Set([
  'IO_ERROR',
  'PERMISSION_DENIED',
  'STORAGE_FULL',
  'SQLITE_BUSY',
  'SQLITE_LOCKED',
  'UNAVAILABLE',
  'LOCAL_SERVER_UNAVAILABLE',
  'LOCAL_SERVER_START_TIMEOUT',
  'NETWORK_UNAVAILABLE',
  'PORT_IN_USE',
]);
const edgeCodes = new Set([
  'INVALID_RESPONSE',
  'INVALID_CURSOR',
  'REQUEST_TOO_LARGE',
  'RESULT_TOO_LARGE',
  'EXTENSION_OFFLINE',
  'BRIDGE_PROTOCOL_MISMATCH',
  'ENVIRONMENT_MISMATCH',
  'UPDATE_EXTENSION',
  'UPDATE_COMPANION',
  'SERVICE_DRAINING',
  'FORBIDDEN',
  'UNAUTHORIZED',
  'REQUEST_FAILED',
  'METHOD_NOT_FOUND',
  'LIMIT_EXCEEDED',
  'EXTENSION_OPERATION_FAILED',
  'LOCAL_SERVER_REQUEST_FAILED',
  'LOCAL_SERVER_SESSION_FAILED',
  'LOCAL_SERVER_PROTOCOL_MISMATCH',
  'LOCAL_SERVER_VERSION_MISMATCH',
  'LOCAL_SERVER_BUILD_MISMATCH',
  'PLUGIN_UPGRADE_REQUIRED',
  'HOST_OUTDATED',
]);
/** Stable error-code sets shared with the Rust Companion and other hosts. */
export const REVIEW_ERROR_CODES = Object.freeze({
  safe: [...safeCodes].sort(),
  core: [...coreCodes].sort(),
  edge: [...edgeCodes].sort(),
  external: [...externalCodes].sort(),
});

const recordOf = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
const validProfileId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{16}$/.test(value);
const profileSources = new Set([
  'default',
  'config',
  'development',
  'env:COSPACE_WEB_HOME',
  'env:COSPACE_DEV_HOME',
]);
const profileLocations = new Set(['inside-home', 'outside-home']);
const profilePresence = new Set(['present', 'missing']);
const validBuildId = (value: unknown): value is string =>
  typeof value === 'string' && /^[0-9a-f]{12}$/.test(value);
export const validRequestId = (value: unknown): value is string => isCoSpaceId(value);
export function safeErrorCode(error: unknown): string {
  try {
    const fields = recordOf(error);
    const code = fields?.code;
    if (code === 'EACCES' || code === 'EPERM') return 'PERMISSION_DENIED';
    if (code === 'ENOSPC') return 'STORAGE_FULL';
    if (code === 'EEXIST') return 'ALREADY_EXISTS';
    if (code === 'EADDRINUSE') return 'PORT_IN_USE';
    if (
      typeof code === 'string' &&
      ['ECONNREFUSED', 'ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNRESET'].includes(code)
    )
      return 'NETWORK_UNAVAILABLE';
    if (typeof code === 'string' && ['ENOENT', 'ENOTDIR', 'EIO'].includes(code)) return 'IO_ERROR';
    const errcode = fields?.errcode;
    if (code === 'ERR_SQLITE_ERROR' && typeof errcode === 'number' && Number.isInteger(errcode)) {
      const primary = errcode & 255;
      if (primary === 5) return 'SQLITE_BUSY';
      if (primary === 6) return 'SQLITE_LOCKED';
    }
    return typeof code === 'string' && safeCodes.has(code) ? code : 'INTERNAL_ERROR';
  } catch {
    return 'INTERNAL_ERROR';
  }
}
export function isKnownReviewError(error: unknown): boolean {
  return safeErrorCode(error) !== 'INTERNAL_ERROR';
}
/** Classify the source of a failure separately from the component that observed it. */
export function safeFaultDomain(error: unknown, fallback: string = 'unknown'): string {
  try {
    const candidate = recordOf(error)?.faultDomain;
    if (typeof candidate === 'string' && faultDomains.has(candidate)) return candidate;
    const code = safeErrorCode(error);
    if (externalCodes.has(code)) return 'external';
    if (coreCodes.has(code)) return 'core';
    if (edgeCodes.has(code)) return 'edge';
    if (faultDomains.has(fallback)) return fallback;
    return 'unknown';
  } catch {
    return 'unknown';
  }
}
export function safeOperation(value: unknown): string {
  return typeof value === 'string' && operations.has(value) ? value : 'other';
}

export interface DiagnosticRecord extends Record<string, unknown> {
  schemaVersion: 1;
  timestamp: string;
  level: 'info' | 'warn' | 'error' | 'debug';
  event: string;
  component: string;
  host: string;
  runtimeId: string;
}

const safeSetHas = (set: ReadonlySet<string>, value: unknown): value is string =>
  typeof value === 'string' && set.has(value);

export function sanitizeEvent(value: unknown): DiagnosticRecord | null {
  const input = recordOf(value);
  if (
    !input ||
    input.schemaVersion !== 1 ||
    typeof input.event !== 'string' ||
    !events.has(input.event) ||
    typeof input.component !== 'string' ||
    !components.has(input.component) ||
    typeof input.host !== 'string' ||
    !hosts.has(input.host) ||
    typeof input.level !== 'string' ||
    !['info', 'warn', 'error', 'debug'].includes(input.level) ||
    !validRequestId(input.runtimeId)
  )
    return null;
  if (
    typeof input.timestamp !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(input.timestamp) ||
    !Number.isFinite(Date.parse(input.timestamp))
  )
    return null;
  const result: DiagnosticRecord = {
    schemaVersion: 1,
    timestamp: input.timestamp,
    level: input.level as DiagnosticRecord['level'],
    event: input.event,
    component: input.component,
    host: input.host,
    runtimeId: input.runtimeId,
  };
  if (
    typeof input.appVersion === 'string' &&
    /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(input.appVersion) &&
    input.appVersion.length <= 64
  )
    result.appVersion = input.appVersion;
  if (validRequestId(input.requestId)) result.requestId = input.requestId;
  if (safeSetHas(faultDomains, input.faultDomain)) result.faultDomain = input.faultDomain;
  if (validRequestId(input.operationId)) result.operationId = input.operationId;
  if (safeSetHas(operations, input.operation)) result.operation = input.operation;
  if (safeSetHas(phases, input.phase)) result.phase = input.phase;
  if (safeSetHas(outcomes, input.outcome)) result.outcome = input.outcome;
  if (safeSetHas(safeCodes, input.errorCode)) result.errorCode = input.errorCode;
  for (const key of ['durationMs', 'count', 'protocolVersion', 'dataLayoutVersion']) {
    const metric = input[key];
    if (
      typeof metric === 'number' &&
      Number.isSafeInteger(metric) &&
      metric >= 0 &&
      metric <= 86400000
    )
      result[key] = metric;
  }
  // A profile is the 16-hex digest of the canonical data home; a build id is the
  // 12-hex digest of one installed runtime's asset hashes. Both are opaque, so
  // recording them never exposes a local path or document content.
  if (validProfileId(input.profileId)) result.profileId = input.profileId;
  if (safeSetHas(profileSources, input.profileSource)) result.profileSource = input.profileSource;
  if (safeSetHas(profileLocations, input.profileLocation))
    result.profileLocation = input.profileLocation;
  if (safeSetHas(profilePresence, input.profilePresence))
    result.profilePresence = input.profilePresence;
  if (input.mode === 'dev' || input.mode === 'prod') result.mode = input.mode;
  if (validBuildId(input.buildId)) result.buildId = input.buildId;
  return result;
}
export function createDiagnostics({
  sink = () => {},
  host,
  component,
  runtimeId,
  appVersion,
  debugUntil = 0,
}: {
  sink?: (record: DiagnosticRecord) => void;
  host: string;
  component: string;
  runtimeId: string | null;
  appVersion?: string;
  debugUntil?: number | (() => number);
}): (event: string, fields?: Record<string, unknown>) => void {
  return (event: string, fields: Record<string, unknown> = {}) => {
    try {
      const deadline = typeof debugUntil === 'function' ? debugUntil() : debugUntil;
      if (fields.level === 'debug' && Date.now() >= deadline) return;
      const record = sanitizeEvent({
        ...fields,
        schemaVersion: 1,
        timestamp: new Date().toISOString(),
        event,
        component,
        host,
        runtimeId,
        appVersion,
        level: fields.level || 'info',
      });
      if (record) sink(record);
    } catch {
      /* diagnostics never affect the operation */
    }
  };
}
