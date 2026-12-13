/** Runtime message shapes accepted by the extension service worker. */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

export type ExtensionRequest =
  | { type: 'review-api'; method: string; args?: Record<string, unknown> }
  | { type: 'backup-export' }
  | { type: 'backup-import'; backupText: string }
  | { type: 'backup-integrity' }
  | { type: 'backup-repair' }
  | { type: 'backup-export-plan' }
  | { type: 'backup-export-part'; token: string; index: number }
  | { type: 'backup-import-begin' }
  | { type: 'backup-import-part'; token: string; index: number; text: string }
  | { type: 'backup-import-finish'; token: string; manifestText?: string }
  | { type: 'read-document'; id: string }
  | {
      type: 'decide';
      id: string;
      revision: number;
      operationId: string;
      suggestionId: string | number;
      decision: 'accept' | 'reject';
    }
  | {
      type: 'comment';
      id: string;
      revision: number;
      operationId?: string;
      quote: string;
      text: string;
      anchor: { from: number; to: number; version?: number };
    }
  | { type: 'bridge-ping' }
  | { type: 'change-feed-ping' }
  | { type: 'sessions' }
  | { type: 'agents' }
  | { type: 'bridge-state-query' }
  | { type: 'companion-status'; force: boolean }
  | { type: 'companion-start' }
  | { type: 'review-change' | 'bridge-state' };

function parseCommentAnchor(value: unknown): { from: number; to: number; version?: number } | null {
  if (!isRecord(value) || !('from' in value) || !('to' in value)) return null;
  if (
    typeof value.from !== 'number' ||
    !Number.isSafeInteger(value.from) ||
    value.from < 0 ||
    typeof value.to !== 'number' ||
    !Number.isSafeInteger(value.to) ||
    value.to < 0 ||
    (value.version !== undefined &&
      (typeof value.version !== 'number' ||
        !Number.isSafeInteger(value.version) ||
        value.version < 0))
  )
    return null;
  return {
    from: value.from,
    to: value.to,
    ...(value.version !== undefined ? { version: value.version } : {}),
  };
}

export function parseExtensionRequest(value: unknown): ExtensionRequest | null {
  if (!isRecord(value) || typeof value.type !== 'string') return null;
  if (value.type === 'backup-export') return { type: value.type };
  if (value.type === 'backup-integrity' || value.type === 'backup-repair')
    return { type: value.type };
  if (value.type === 'backup-export-plan') return { type: value.type };
  if (value.type === 'backup-import-begin') return { type: value.type };
  if (
    value.type === 'backup-export-part' &&
    typeof value.token === 'string' &&
    typeof value.index === 'number' &&
    Number.isSafeInteger(value.index) &&
    value.index >= 0
  )
    return { type: value.type, token: value.token, index: value.index };
  if (
    value.type === 'backup-import-part' &&
    typeof value.token === 'string' &&
    typeof value.index === 'number' &&
    Number.isSafeInteger(value.index) &&
    value.index >= 0 &&
    typeof value.text === 'string'
  )
    return { type: value.type, token: value.token, index: value.index, text: value.text };
  if (value.type === 'backup-import-finish' && typeof value.token === 'string') {
    if (value.manifestText !== undefined && typeof value.manifestText !== 'string') return null;
    return {
      type: value.type,
      token: value.token,
      ...(value.manifestText === undefined ? {} : { manifestText: value.manifestText }),
    };
  }
  if (value.type === 'backup-import' && typeof value.backupText === 'string')
    return { type: value.type, backupText: value.backupText };
  if (value.type === 'review-api') {
    if (typeof value.method !== 'string') return null;
    if (value.args !== undefined && !isRecord(value.args)) return null;
    return {
      type: 'review-api',
      method: value.method,
      ...(isRecord(value.args) ? { args: value.args } : {}),
    };
  }
  if (value.type === 'read-document' && typeof value.id === 'string')
    return { type: value.type, id: value.id };
  if (
    value.type === 'decide' &&
    typeof value.id === 'string' &&
    typeof value.revision === 'number' &&
    Number.isSafeInteger(value.revision) &&
    value.revision >= 0 &&
    typeof value.operationId === 'string' &&
    (typeof value.suggestionId === 'string' || typeof value.suggestionId === 'number') &&
    (value.decision === 'accept' || value.decision === 'reject')
  )
    return {
      type: value.type,
      id: value.id,
      revision: value.revision,
      operationId: value.operationId,
      suggestionId: value.suggestionId,
      decision: value.decision,
    };
  if (
    value.type === 'comment' &&
    typeof value.id === 'string' &&
    typeof value.revision === 'number' &&
    Number.isSafeInteger(value.revision) &&
    value.revision >= 0 &&
    typeof value.quote === 'string' &&
    typeof value.text === 'string' &&
    (value.operationId === undefined || typeof value.operationId === 'string')
  ) {
    const anchor = parseCommentAnchor(value.anchor);
    if (!anchor) return null;
    return {
      type: value.type,
      id: value.id,
      revision: value.revision,
      quote: value.quote,
      text: value.text,
      ...(value.operationId !== undefined ? { operationId: value.operationId } : {}),
      anchor,
    };
  }
  if (
    value.type === 'bridge-ping' ||
    value.type === 'change-feed-ping' ||
    value.type === 'sessions' ||
    value.type === 'agents' ||
    value.type === 'bridge-state-query' ||
    value.type === 'review-change' ||
    value.type === 'bridge-state'
  )
    return { type: value.type };
  if (value.type === 'companion-status' && Object.keys(value).length <= 2) {
    if (value.force !== undefined && typeof value.force !== 'boolean') return null;
    return { type: 'companion-status', force: value.force === true };
  }
  if (value.type === 'companion-start' && Object.keys(value).length === 1)
    return { type: 'companion-start' };
  return null;
}
