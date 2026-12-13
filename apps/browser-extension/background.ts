import { translateExtension } from './i18n.ts';
import { createId } from '@cospace/id';
import { compatibleCompanionVersion, hasExclusiveAccess } from './bridge-access.ts';
import { setToolbarStatus } from './toolbar-status.ts';
import { parseCompanionUpdateStart, parseCompanionUpdateStatus } from './companion-update.ts';
import {
  BRIDGE_PROTOCOL_MAX_SUPPORTED,
  BRIDGE_PROTOCOL_MIN_SUPPORTED,
  BRIDGE_PROTOCOL_VERSION,
  NATIVE_HOST_REQUEST_ID_PATTERN,
  NATIVE_HOST_NAME,
} from '../agent-co-space/native-host-config.ts';
import { BROWSER_EXTENSION_VERSION } from './version.ts';
import { agentLabelPattern } from '../../packages/agents/label.generated.ts';
import { ReviewKernel, dispatchReviewApi } from '../../packages/review-core/index.ts';
import { IndexedDbReviewStorage } from '../../packages/storage-indexeddb/index.ts';
import {
  assertReviewApiMethod,
  createReviewApi,
  validateReviewApiArgs,
  validateReviewApiResult,
} from '../../packages/adapter-contract/src/index.ts';
import type {
  ReviewApiMethod,
  ReviewApiRequestMap,
  ReviewApiResultMap,
} from '../../packages/adapter-contract/src/index.ts';
import {
  dispatchKernelBridgeCall,
  unpackKernelArguments,
} from '../../packages/transport-mcp/kernel-bridge.ts';
import { safeErrorCode, safeFaultDomain } from '../../packages/diagnostics/src/index.ts';
import type { ChangeSet } from '../../packages/transport-http/change-feed.ts';
const reviewStorage = new IndexedDbReviewStorage({ onCommit: publishCommittedChange });
const reviewKernel = new ReviewKernel(reviewStorage);

// One chunked transfer at a time. A token keeps every message to one part, so a
// large profile never has to cross the message boundary in a single value; the
// worker holds the parts only while the user is downloading or importing.
interface ExportSession {
  token: string;
  parts: string[];
  manifest: unknown;
}
interface ImportSession {
  token: string;
  parts: string[];
}
let exportSession: ExportSession | null = null;
let importSession: ImportSession | null = null;
const reviewApi = createReviewApi({
  request: async <K extends ReviewApiMethod>(
    method: K,
    args: ReviewApiRequestMap[K],
  ): Promise<ReviewApiResultMap[K]> =>
    validateReviewApiResult(method, await dispatchReviewApi(reviewKernel, method, args)),
});
function responseErrorCode(error: unknown): string {
  const code = safeErrorCode(error);
  return code === 'INTERNAL_ERROR' ? 'EXTENSION_OPERATION_FAILED' : code;
}
const safeBridgeErrorMessage = 'CoSpace could not complete the operation.';
// Keep only the active Native Messaging connection and its in-flight replies.
// The Port is also the intentional service-worker keepalive while the host is online.
interface HostReplyError {
  code: string;
  message: string;
}
type HostReply =
  | { kind: 'mcp-request'; id: string; method: string; args?: unknown }
  | {
      kind: 'mcp-status';
      instanceId: string;
      companionVersion: string;
      agent?: string;
      running: boolean;
    }
  | { kind: 'lifecycle'; event: 'bridge-in-use' | 'restarting' }
  | { kind?: never; id: string; error?: HostReplyError; result?: unknown };
interface PendingReply {
  resolve(value: unknown): void;
  reject(error: Error): void;
}
type ExtensionRequest =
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

interface McpRuntimeStatus {
  instanceId: string;
  companionVersion: string;
  /** Self-declared Agent label; `null` when the session reported none. */
  agent: string | null;
  lastSeenAt: number;
}

const stableVersionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
/** Self-declared Agent label: lowercase letters, digits and dashes. */

const mcpStatusLifetimeMs = 3 * 60 * 1000;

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

function parseExtensionRequest(value: unknown): ExtensionRequest | null {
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
let port: chrome.runtime.Port | null = null;
let nextId = 0;
const pending = new Map<string, PendingReply>();
const mcpRuntimeStatuses = new Map<string, McpRuntimeStatus>();
/** Storage key for the last Agent that reached this machine. */
const LAST_SESSION_KEY = 'cospace.lastSession';
/** Throttle for that record: the popup only needs minute precision. */
let lastSessionWriteAt = 0;
const bridgeReconnectAlarm = 'cospace-bridge-reconnect';
let bridgeCheck: Promise<unknown> | null = null;
let bridgeInUse = false;
let bridgeVerified = false;
const reconnectAfterKey = 'companionUpdateReconnectAfter';
let updateReconnectAfter = 0;
const restoreReconnectWindow = (async () => {
  try {
    const saved = await chrome.storage?.session?.get(reconnectAfterKey);
    const timestamp = saved?.[reconnectAfterKey];
    if (
      typeof timestamp === 'number' &&
      Number.isFinite(timestamp) &&
      timestamp > Date.now() &&
      timestamp <= Date.now() + 30_000
    )
      updateReconnectAfter = Math.max(updateReconnectAfter, timestamp);
  } catch {
    // An unavailable session store only affects the brief reconnect delay.
  }
})();

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseHostReply(value: unknown): HostReply | null {
  if (!isRecord(value)) return null;
  if (value.kind === 'mcp-status') {
    const agent =
      typeof value.agent === 'string' && agentLabelPattern.test(value.agent)
        ? value.agent
        : undefined;
    if (
      typeof value.instanceId !== 'string' ||
      !NATIVE_HOST_REQUEST_ID_PATTERN.test(value.instanceId) ||
      typeof value.companionVersion !== 'string' ||
      !stableVersionPattern.test(value.companionVersion)
    )
      return null;
    return {
      kind: 'mcp-status',
      instanceId: value.instanceId,
      companionVersion: value.companionVersion,
      ...(agent ? { agent } : {}),
      running: value.running === true,
    };
  }
  if (value.kind === 'lifecycle') {
    if (value.event !== 'bridge-in-use' && value.event !== 'restarting') return null;
    return { kind: 'lifecycle', event: value.event };
  }
  if (typeof value.id !== 'string' || value.id.length === 0) return null;
  if (value.kind === 'mcp-request') {
    if (typeof value.method !== 'string' || value.method.length === 0) return null;
    return {
      kind: 'mcp-request',
      id: value.id,
      method: value.method,
      ...(value.args !== undefined ? { args: value.args } : {}),
    };
  }
  let error: HostReplyError | undefined;
  if (value.error !== undefined) {
    if (
      !isRecord(value.error) ||
      typeof value.error.code !== 'string' ||
      typeof value.error.message !== 'string'
    )
      return null;
    error = { code: value.error.code, message: value.error.message };
  }
  return {
    id: value.id,
    ...(error ? { error } : {}),
    ...('result' in value ? { result: value.result } : {}),
  };
}

function connectHost() {
  if (port) return port;
  port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  port.onMessage.addListener((raw: unknown) => {
    const message = parseHostReply(raw);
    if (!message) return;
    if (message.kind === 'lifecycle') {
      if (message.event === 'restarting') {
        setToolbarStatus('attention');
        updateReconnectAfter = Date.now() + 20_000;
        void chrome.storage?.session
          ?.set({ [reconnectAfterKey]: updateReconnectAfter })
          .catch(() => {});
        void broadcast({ type: 'companion-restarting' });
      } else {
        bridgeInUse = true;
        setToolbarStatus('attention');
        void chrome.alarms.clear(bridgeReconnectAlarm);
        for (const waiter of pending.values()) {
          waiter.reject(
            Object.assign(new Error('Browser bridge in use'), { code: 'BRIDGE_IN_USE' }),
          );
        }
        pending.clear();
        void broadcast({ type: 'bridge-state', connected: false, inUse: true });
      }
      return;
    }
    if (message.kind === 'mcp-status') {
      recordSessionStatus(message);
      return;
    }
    if (message.kind === 'mcp-request') {
      void (async () => {
        try {
          if (!bridgeVerified)
            throw Object.assign(new Error('Companion must be updated'), {
              code: 'UPDATE_COMPANION',
            });
          const result = await dispatchNativeRequest(message.method, message.args);
          const response = JSON.stringify({ id: message.id, result });
          if (new TextEncoder().encode(response).byteLength > 900 * 1024) {
            port?.postMessage({
              id: message.id,
              error: {
                code: 'RESULT_TOO_LARGE',
                message:
                  'This result exceeds the browser bridge message limit. Use space_document_read with version and from/to for large documents.',
              },
            });
          } else port?.postMessage({ id: message.id, result });
        } catch (error: unknown) {
          port?.postMessage({
            id: message.id,
            error: {
              code: responseErrorCode(error),
              message: safeBridgeErrorMessage,
            },
          });
        }
      })();
      return;
    }
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    if (message.error) {
      waiter.reject(
        Object.assign(new Error(safeBridgeErrorMessage), {
          code: responseErrorCode(message.error),
        }),
      );
    } else {
      waiter.resolve(message.result);
    }
  });
  port.onDisconnect.addListener(() => {
    port = null;
    bridgeVerified = false;
    for (const waiter of pending.values()) waiter.reject(new Error('Native bridge disconnected'));
    pending.clear();
    setToolbarStatus(bridgeInUse || Date.now() < updateReconnectAfter ? 'attention' : 'offline');
    void broadcast({ type: 'bridge-state', connected: false, inUse: bridgeInUse });
    if (!bridgeInUse) scheduleBridgeReconnect();
  });
  return port;
}

function recordSessionStatus(message: Extract<HostReply, { kind: 'mcp-status' }>): void {
  const status: McpRuntimeStatus = {
    instanceId: message.instanceId,
    companionVersion: message.companionVersion,
    agent: message.agent ?? null,
    lastSeenAt: Date.now(),
  };
  mcpRuntimeStatuses.set(status.instanceId, status);
  void rememberSession(status);
  void broadcast({ type: 'sessions-changed', sessions: getActiveMcpRuntimeStatuses() });
}

/**
 * Remember that an Agent reached this machine.
 *
 * The popup needs it to tell "configured but idle" apart from "never
 * configured"; the record holds a timestamp and a label, never document data.
 */
async function rememberSession(status: McpRuntimeStatus): Promise<void> {
  const now = Date.now();
  if (now - lastSessionWriteAt < 60_000) return;
  lastSessionWriteAt = now;
  try {
    await chrome.storage.local.set({
      [LAST_SESSION_KEY]: { at: now, agent: status.agent },
    });
  } catch {}
}

async function readLastSession(): Promise<{ at: number; agent: string | null } | null> {
  try {
    const stored = await chrome.storage.local.get(LAST_SESSION_KEY);
    const value = stored[LAST_SESSION_KEY];
    if (typeof value !== 'object' || value === null) return null;
    const record = value as { at?: unknown; agent?: unknown };
    if (typeof record.at !== 'number' || !Number.isFinite(record.at)) return null;
    return { at: record.at, agent: typeof record.agent === 'string' ? record.agent : null };
  } catch {
    return null;
  }
}

/**
 * Ask the host for the read-only Agent inventory.
 *
 * The answer is `{ agents: [{ id, installed, configured, labelled }] }`; it
 * never carries configuration values, so it can be handed to the popup as is.
 */
async function queryAgents(): Promise<{
  agents: unknown[];
  executable: string | null;
  failed: boolean;
}> {
  try {
    const reply = (await hostRequest('agents', {}, 1800)) as {
      agents?: unknown;
      executable?: unknown;
    } | null;
    const agents = reply?.agents;
    if (!Array.isArray(agents)) return { agents: [], executable: null, failed: true };
    const executable = typeof reply?.executable === 'string' ? reply.executable : null;
    return { agents, executable, failed: false };
  } catch {
    // An older Companion answers this method with an error; say so instead of
    // pretending the computer has no Agents.
    return { agents: [], executable: null, failed: true };
  }
}

function getActiveMcpRuntimeStatuses(): McpRuntimeStatus[] {
  const now = Date.now();
  for (const [instanceId, status] of mcpRuntimeStatuses) {
    if (now - status.lastSeenAt > mcpStatusLifetimeMs) mcpRuntimeStatuses.delete(instanceId);
  }
  return [...mcpRuntimeStatuses.values()];
}

async function broadcast(message: Record<string, unknown>): Promise<void> {
  try {
    await chrome.runtime.sendMessage(message);
  } catch {}
}
/** Route private Host preview requests through the existing review dispatcher. */
async function dispatchNativeRequest(method: string, args: unknown): Promise<unknown> {
  if (method === 'previewAsset') return readPreviewAsset(args);
  if (method !== 'previewReviewApi')
    return dispatchKernelBridgeCall(reviewKernel, method, unpackKernelArguments(args));

  if (!isRecord(args) || !isRecord(args.args) || typeof args.args.docId !== 'string')
    throw Object.assign(new Error('Invalid review request'), { code: 'INVALID_INPUT' });
  const input = args.args;
  switch (args.method) {
    case 'readCollaboration':
      return {
        global: null,
        document: await reviewKernel.readInstructions('document', args.args.docId),
      };
    case 'saveInstructions':
      if (input.scope !== 'document')
        throw Object.assign(new Error('Invalid document scope'), { code: 'FORBIDDEN' });
      return reviewApi.request(
        'saveInstructions',
        validateReviewApiArgs('saveInstructions', input),
      );
    case 'readDocument':
    case 'updateDocument':
    case 'decide':
    case 'listComments':
    case 'createComment':
    case 'deleteComment':
      return reviewApi.request(args.method, validateReviewApiArgs(args.method, input));
    default:
      throw Object.assign(new Error('Invalid preview method'), { code: 'FORBIDDEN' });
  }
}

/** Serve a bounded chunk of one bundled review asset over the private native bridge. */
async function readPreviewAsset(args: unknown): Promise<string> {
  if (!isRecord(args)) throw new Error('Invalid preview request');
  const { name, offset, length } = args;
  if (
    (name !== 'preview.js' && name !== 'preview.css') ||
    typeof offset !== 'number' ||
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    offset > 8 * 1024 * 1024 ||
    typeof length !== 'number' ||
    !Number.isSafeInteger(length) ||
    length < 1 ||
    length > 192 * 1024
  )
    throw new Error('Invalid preview request');
  const response = await fetch(chrome.runtime.getURL(name));
  if (!response.ok) throw new Error('Preview asset unavailable');
  const asset = await response.blob();
  const bytes = new Uint8Array(await asset.slice(offset, offset + length).arrayBuffer());
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function publishCommittedChange(change: ChangeSet | null | undefined): void {
  if (!change) return;
  for (const item of change?.documentsChanged || []) {
    if (bridgeVerified) {
      try {
        port?.postMessage({ kind: 'preview-change', docId: item.id });
      } catch {
        // The native port may already be closing.
      }
    }
    void broadcast({
      type: 'review-change',
      event: {
        type: 'changed',
        documentId: item.id,
        ...(Number.isInteger(item.revision) ? { revision: item.revision } : {}),
        ...(item.deleted ? { deleted: true } : {}),
        kinds: ['document.changed'],
      },
    });
  }
  if (Number.isInteger(change?.treeRevision))
    void broadcast({
      type: 'review-change',
      event: { type: 'tree.changed', treeRevision: change.treeRevision },
    });
}

async function hostRequest(
  method: string,
  payload: Record<string, unknown> = {},
  timeoutMs = 5000,
): Promise<unknown> {
  await restoreReconnectWindow;
  if (Date.now() < updateReconnectAfter)
    throw Object.assign(new Error('The Companion is switching versions'), {
      code: 'SERVICE_DRAINING',
    });
  const active = connectHost();
  const id = `r${++nextId}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('Native bridge timeout'));
    }, timeoutMs);
    pending.set(id, {
      resolve: (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      reject: (error) => {
        clearTimeout(timer);
        reject(error);
      },
    });
    active.postMessage({ id, method, payload });
  });
}

async function queryCompanionUpdate(
  force = false,
): Promise<ReturnType<typeof parseCompanionUpdateStatus>> {
  if (bridgeInUse)
    throw Object.assign(new Error('Browser bridge in use'), { code: 'BRIDGE_IN_USE' });
  const raw = await hostRequest('status', { force }, 1800);
  const status = parseCompanionUpdateStatus(raw);
  if (!status)
    throw Object.assign(new Error('Invalid update status'), { code: 'INVALID_RESPONSE' });
  if (status.operation?.phase === 'reconnecting' && !bridgeVerified)
    void ensureBridgeConnected().catch(() => {});
  return status;
}

async function startCompanionUpdate(sender: chrome.runtime.MessageSender): Promise<unknown> {
  if (sender.url !== chrome.runtime.getURL('popup.html'))
    throw Object.assign(new Error('Update requires a popup action'), { code: 'FORBIDDEN' });
  const status = await queryCompanionUpdate();
  if (
    !status ||
    !status.capabilities.includes('start') ||
    bridgeInUse ||
    (status.check.state !== 'available' && status.operation?.phase !== 'retryable')
  )
    throw Object.assign(new Error('No update is available'), { code: 'UNAVAILABLE' });
  const result = await hostRequest('start', {
    extensionProtocol: {
      min: BRIDGE_PROTOCOL_MIN_SUPPORTED,
      max: BRIDGE_PROTOCOL_MAX_SUPPORTED,
    },
  });
  const accepted = parseCompanionUpdateStart(result);
  if (!accepted)
    throw Object.assign(new Error('Invalid update response'), { code: 'INVALID_RESPONSE' });
  return accepted;
}

async function pingHost(): Promise<unknown> {
  return hostRequest('ping', {
    protocolVersion: BRIDGE_PROTOCOL_VERSION,
    minSupportedProtocolVersion: BRIDGE_PROTOCOL_MIN_SUPPORTED,
    maxSupportedProtocolVersion: BRIDGE_PROTOCOL_MAX_SUPPORTED,
    extensionVersion: BROWSER_EXTENSION_VERSION,
  });
}

function scheduleBridgeReconnect(): void {
  void chrome.alarms.create(bridgeReconnectAlarm, { periodInMinutes: 0.5 });
}

async function ensureBridgeConnected(): Promise<unknown> {
  if (bridgeCheck) return bridgeCheck;
  // A previous conflict may have ended while this browser was disconnected.
  // Only a new explicit host signal confirms that it is still present.
  bridgeInUse = false;
  if (!bridgeVerified) setToolbarStatus('attention');
  bridgeCheck = pingHost()
    .then((result) => {
      if (!hasExclusiveAccess(result)) {
        throw Object.assign(new Error('Companion must be updated'), { code: 'UPDATE_COMPANION' });
      }
      bridgeVerified = true;
      setToolbarStatus(compatibleCompanionVersion(result) === null ? 'attention' : 'online');
      void hostRequest('previewReady', { language: translateExtension('htmlLang') }).catch(
        () => {},
      );
      bridgeInUse = false;
      void broadcast({ type: 'bridge-state', connected: true, inUse: false });
      void chrome.alarms.clear(bridgeReconnectAlarm);
      return result;
    })
    .catch((error: unknown) => {
      const code = responseErrorCode(error);
      const needsAttention =
        bridgeInUse ||
        Date.now() < updateReconnectAfter ||
        code === 'BRIDGE_IN_USE' ||
        code === 'UPDATE_EXTENSION' ||
        code === 'UPDATE_COMPANION' ||
        code === 'BRIDGE_PROTOCOL_MISMATCH' ||
        code === 'SERVICE_DRAINING';
      setToolbarStatus(needsAttention ? 'attention' : 'offline');
      void broadcast({ type: 'bridge-state', connected: false, inUse: bridgeInUse });
      if (!bridgeInUse) scheduleBridgeReconnect();
      throw error;
    })
    .finally(() => {
      bridgeCheck = null;
    });
  return bridgeCheck;
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== bridgeReconnectAlarm) return;
  if (bridgeInUse) return;
  void ensureBridgeConnected().catch(() => {});
});
chrome.runtime.onInstalled.addListener(() => {
  void ensureBridgeConnected().catch(() => {});
});
chrome.runtime.onStartup.addListener(() => {
  void ensureBridgeConnected().catch(() => {});
});

chrome.runtime.onMessage.addListener((raw: unknown, sender, sendResponse) => {
  const message = parseExtensionRequest(raw);
  if (!message) return;
  if (sender.id !== chrome.runtime.id) return;
  if (message.type === 'review-change' || message.type === 'bridge-state') return;
  void (async () => {
    try {
      let result: unknown;
      if (
        [
          'review-api',
          'backup-export',
          'backup-import',
          'backup-integrity',
          'backup-repair',
          'backup-export-plan',
          'backup-export-part',
          'backup-import-begin',
          'backup-import-part',
          'backup-import-finish',
          'read-document',
          'decide',
          'comment',
        ].includes(message.type)
      ) {
        // Let an already-started handshake settle so a confirmed conflict
        // cannot race a local request. An unavailable or old host does not
        // prevent the browser's own storage from being used.
        if (bridgeCheck) await bridgeCheck.catch(() => {});
        if (bridgeInUse)
          throw Object.assign(new Error('Browser bridge in use'), { code: 'BRIDGE_IN_USE' });
      }
      if (message.type === 'review-api') {
        const method = assertReviewApiMethod(message.method);
        result = await reviewApi.request(method, message.args || {});
      } else if (message.type === 'backup-export') result = await reviewStorage.exportBackupText();
      else if (message.type === 'backup-integrity') result = await reviewStorage.inspectIntegrity();
      else if (message.type === 'backup-export-plan') {
        const { parts, manifest } = await reviewStorage.exportBackupChunks();
        exportSession = { token: crypto.randomUUID(), parts, manifest };
        result = { token: exportSession.token, parts: parts.length, manifest };
      } else if (message.type === 'backup-export-part') {
        if (!exportSession || exportSession.token !== message.token)
          throw Object.assign(new Error('Backup export session is not available'), {
            code: 'INVALID_INPUT',
          });
        const part = exportSession.parts[message.index];
        if (typeof part !== 'string')
          throw Object.assign(new Error('Backup part is out of range'), { code: 'INVALID_INPUT' });
        result = part;
      } else if (message.type === 'backup-import-begin') {
        importSession = { token: crypto.randomUUID(), parts: [] };
        result = { token: importSession.token };
      } else if (message.type === 'backup-import-part') {
        if (!importSession || importSession.token !== message.token)
          throw Object.assign(new Error('Backup import session is not available'), {
            code: 'INVALID_INPUT',
          });
        importSession.parts[message.index] = message.text;
        result = { received: importSession.parts.length };
      } else if (message.type === 'backup-import-finish') {
        if (!importSession || importSession.token !== message.token)
          throw Object.assign(new Error('Backup import session is not available'), {
            code: 'INVALID_INPUT',
          });
        const parts = importSession.parts;
        if (parts.some((part) => typeof part !== 'string'))
          throw Object.assign(new Error('The backup is missing a part'), {
            code: 'INVALID_INPUT',
          });
        // The manifest travels as text so it is parsed at this boundary; the
        // storage layer validates its shape and every digest before writing.
        let manifest: unknown;
        if (message.manifestText !== undefined) {
          try {
            manifest = JSON.parse(message.manifestText) as unknown;
          } catch {
            throw Object.assign(new Error('The backup manifest is not valid JSON'), {
              code: 'INVALID_INPUT',
            });
          }
        }
        result = await reviewStorage.restoreBackupParts(parts, manifest);
        importSession = null;
        await broadcast({ type: 'review-change', event: { type: 'reset' } });
      } else if (message.type === 'backup-repair') {
        result = await reviewStorage.discardUnreadableDocuments();
        await broadcast({ type: 'review-change', event: { type: 'reset' } });
      } else if (message.type === 'backup-import') {
        result = await reviewStorage.restoreBackupText(message.backupText);
        await broadcast({ type: 'review-change', event: { type: 'reset' } });
      } else if (message.type === 'read-document')
        result = await reviewKernel.readReviewDocument(message.id);
      else if (message.type === 'decide') {
        const decision = await reviewKernel.decide({
          docId: message.id,
          revision: message.revision,
          operationId: message.operationId,
          suggestionId: String(message.suggestionId),
          decision: message.decision,
        });
        result = { ...decision, document: await reviewKernel.readReviewDocument(message.id) };
      } else if (message.type === 'comment')
        result = await reviewKernel.createComment({
          docId: message.id,
          revision: message.revision,
          operationId: message.operationId || createId(),
          quote: message.quote,
          body: message.text,
          anchor: message.anchor,
        });
      else if (message.type === 'bridge-ping') result = await ensureBridgeConnected();
      else if (message.type === 'sessions')
        result = { sessions: getActiveMcpRuntimeStatuses(), lastSession: await readLastSession() };
      else if (message.type === 'agents') result = await queryAgents();
      else if (message.type === 'bridge-state-query') {
        if (bridgeCheck) await bridgeCheck.catch(() => {});
        result = { connected: bridgeVerified, inUse: bridgeInUse };
      } else if (message.type === 'companion-status')
        result = await queryCompanionUpdate(message.force);
      else if (message.type === 'companion-start') result = await startCompanionUpdate(sender);
      // The document change feed is the runtime message channel itself, so an
      // answer proves the page will receive broadcasts until the worker dies.
      else if (message.type === 'change-feed-ping') result = { connected: true };
      else throw new Error('Unknown extension request');
      sendResponse({ ok: true, result });
    } catch (error: unknown) {
      const code = bridgeInUse ? 'BRIDGE_IN_USE' : responseErrorCode(error);
      const faultDomain = safeFaultDomain(error);
      const phase =
        error !== null &&
        typeof error === 'object' &&
        'phase' in error &&
        typeof error.phase === 'string'
          ? error.phase
          : 'message-handler';
      sendResponse({ ok: false, code, faultDomain, phase });
    }
  })();
  return true;
});

// A service worker is recreated after reloads and browser updates.
void ensureBridgeConnected().catch(() => {});
