/** Browser transport to the CoSpace Host HTTP route; every surface shares it. */
import { COSPACE_API_PATH, COSPACE_EVENTS_PATH } from './http-handler.ts';
import {
  safeErrorCode,
  safeFaultDomain,
  safeOperation,
  validRequestId,
} from '../diagnostics/src/index.ts';
import { browserDiagnostic, newRequestId } from '../diagnostics/src/browser.ts';
import type {
  ReviewApiMethod,
  ReviewApiRequestMap,
  ReviewApiResultMap,
  ReviewChangeEvent,
  StorageRepairResult,
} from '../adapter-contract/src/index.ts';

type ConnectionState = 'idle' | 'connecting' | 'connected' | 'disconnected';
interface UserIdentity {
  signedIn: boolean;
  name?: string;
  avatarUrl?: string;
}
interface SendCommentsResult {
  requestId: string;
  status: string;
  sessionId?: string;
  createdSession?: boolean;
  workspace?: { workspaceId?: string | null; title?: string | null; path?: string | null };
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
function parseUserIdentity(value: unknown): UserIdentity | null {
  if (value === null) return null;
  if (!isRecord(value) || typeof value.signedIn !== 'boolean')
    throw new TypeError('Invalid user identity response');
  return {
    signedIn: value.signedIn,
    ...(typeof value.name === 'string' ? { name: value.name } : {}),
    ...(typeof value.avatarUrl === 'string' ? { avatarUrl: value.avatarUrl } : {}),
  };
}
function parseSendCommentsResult(value: unknown): SendCommentsResult {
  if (!isRecord(value) || typeof value.requestId !== 'string' || typeof value.status !== 'string')
    throw new TypeError('Invalid comment send response');
  const workspace = isRecord(value.workspace)
    ? {
        ...(typeof value.workspace.workspaceId === 'string' || value.workspace.workspaceId === null
          ? { workspaceId: value.workspace.workspaceId }
          : {}),
        ...(typeof value.workspace.title === 'string' || value.workspace.title === null
          ? { title: value.workspace.title }
          : {}),
        ...(typeof value.workspace.path === 'string' || value.workspace.path === null
          ? { path: value.workspace.path }
          : {}),
      }
    : undefined;
  return {
    requestId: value.requestId,
    status: value.status,
    ...(typeof value.sessionId === 'string' ? { sessionId: value.sessionId } : {}),
    ...(typeof value.createdSession === 'boolean' ? { createdSession: value.createdSession } : {}),
    ...(workspace ? { workspace } : {}),
  };
}
const REPAIR_STATUSES = new Set(['migrated', 'already-migrated', 'already-open']);
function parseStorageRepairResult(value: unknown): StorageRepairResult {
  if (
    !isRecord(value) ||
    typeof value.status !== 'string' ||
    !REPAIR_STATUSES.has(value.status) ||
    typeof value.documents !== 'number' ||
    !Number.isSafeInteger(value.documents) ||
    !(value.backup === null || typeof value.backup === 'string')
  )
    throw Object.assign(new Error('Invalid storage repair response'), {
      code: 'INTERNAL_ERROR',
    });
  return {
    status: value.status as StorageRepairResult['status'],
    documents: value.documents,
    backup: value.backup,
  };
}
interface ChangeSubscription {
  listener: (event: ReviewChangeEvent) => void;
  onStatus?: (status: ConnectionState) => void;
}
function parseChangeEvent(value: unknown): ReviewChangeEvent | null {
  if (!isRecord(value) || typeof value.type !== 'string') return null;
  const cursor = value.cursor;
  const runtimeId = value.runtimeId;
  if (
    (cursor !== undefined &&
      (typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0)) ||
    (runtimeId !== undefined && typeof runtimeId !== 'string')
  )
    return null;
  const common = {
    ...(cursor !== undefined ? { cursor } : {}),
    ...(runtimeId !== undefined ? { runtimeId } : {}),
  };
  if (value.type === 'ready' || value.type === 'reset') return { type: value.type, ...common };
  if (value.type === 'changed') {
    if (
      typeof value.documentId !== 'string' ||
      value.documentId.length === 0 ||
      (value.revision !== undefined &&
        (typeof value.revision !== 'number' ||
          !Number.isSafeInteger(value.revision) ||
          value.revision < 0)) ||
      (value.kinds !== undefined &&
        (!Array.isArray(value.kinds) || !value.kinds.every((kind) => typeof kind === 'string'))) ||
      (value.deleted !== undefined && typeof value.deleted !== 'boolean')
    )
      return null;
    return {
      type: 'changed',
      documentId: value.documentId,
      ...(value.revision !== undefined ? { revision: value.revision } : {}),
      ...(value.kinds !== undefined ? { kinds: [...value.kinds] } : {}),
      ...(value.deleted !== undefined ? { deleted: value.deleted } : {}),
      ...common,
    };
  }
  if (
    value.type === 'tree.changed' &&
    typeof value.treeRevision === 'number' &&
    Number.isSafeInteger(value.treeRevision) &&
    value.treeRevision >= 0
  )
    return { type: 'tree.changed', treeRevision: value.treeRevision, ...common };
  return null;
}
const changeSubscribers = new Set<ChangeSubscription>();
let changeController: AbortController | null = null;
let reconnectTask: Promise<void> | null = null;
let lastCursor = 0;
let eventRuntimeId: string | null = null;
let connectionState: ConnectionState = 'idle';
// The cross-tab channel is only usable together with the Web Locks guard; not
// creating it under Node keeps module import free of open handles.
const canShareChannel =
  typeof window !== 'undefined' &&
  typeof BroadcastChannel === 'function' &&
  Boolean(navigator.locks?.request);
const changeChannel = canShareChannel ? new BroadcastChannel('cospace-document-changes-v1') : null;
const canShareConnection = () =>
  Boolean(changeChannel && typeof navigator !== 'undefined' && navigator.locks?.request);
const setConnectionState = (state: ConnectionState, broadcast = true) => {
  if (connectionState === state) return;
  connectionState = state;
  browserDiagnostic('stream.state', { outcome: state });
  for (const item of changeSubscribers) item.onStatus?.(state);
  if (broadcast && changeChannel && canShareConnection())
    changeChannel.postMessage({ source: 'cospace', state });
};
const publishChange = (event: ReviewChangeEvent) => {
  for (const item of changeSubscribers) {
    try {
      item.listener(event);
    } catch {}
  }
};
if (changeChannel)
  changeChannel.onmessage = ({ data }) => {
    if (!canShareConnection() || !isRecord(data) || data.source !== 'cospace') return;
    if (
      data.state === 'idle' ||
      data.state === 'connecting' ||
      data.state === 'connected' ||
      data.state === 'disconnected'
    )
      setConnectionState(data.state, false);
    const event = parseChangeEvent(data.event);
    if (event) {
      if (event.runtimeId && eventRuntimeId && event.runtimeId !== eventRuntimeId) lastCursor = 0;
      if (event.runtimeId) eventRuntimeId = event.runtimeId;
      if (Number.isSafeInteger(event.cursor)) lastCursor = Math.max(lastCursor, event.cursor ?? 0);
      publishChange(event);
    }
  };

async function consumeEvents(signal: AbortSignal): Promise<void> {
  while (
    !signal.aborted &&
    changeSubscribers.size &&
    (typeof document === 'undefined' || document.visibilityState !== 'hidden')
  ) {
    setConnectionState('connecting');
    try {
      const response = await fetch(
        `${COSPACE_EVENTS_PATH}?after=${lastCursor}&runtimeId=${encodeURIComponent(eventRuntimeId || '')}`,
        { signal, cache: 'no-store' },
      );
      if (!response.ok || !response.body)
        throw new Error(`Event stream failed: ${response.status}`);
      setConnectionState('connected');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let type = 'message';
      let id = '';
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary;
        while ((boundary = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, boundary).replaceAll('\r', '');
          buffer = buffer.slice(boundary + 2);
          type = 'message';
          id = '';
          let data = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) type = line.slice(6).trim();
            else if (line.startsWith('id:')) id = line.slice(3).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          if (!data) continue;
          let payload: unknown;
          try {
            payload = JSON.parse(data);
          } catch {
            continue;
          }
          if (!isRecord(payload)) continue;
          if (type === 'ready') {
            const event = parseChangeEvent({ type, ...payload });
            if (!event) continue;
            const changedRuntime = Boolean(eventRuntimeId && event.runtimeId !== eventRuntimeId);
            if (changedRuntime) {
              lastCursor = 0;
              const reset: ReviewChangeEvent = { type: 'reset', runtimeId: event.runtimeId };
              publishChange(reset);
              if (changeChannel && canShareConnection())
                changeChannel.postMessage({ source: 'cospace', event: reset });
            }
            eventRuntimeId = event.runtimeId ?? null;
            if (!changedRuntime) lastCursor = Math.max(lastCursor, event.cursor ?? 0);
            publishChange(event);
            if (changeChannel && canShareConnection())
              changeChannel.postMessage({ source: 'cospace', event });
          } else if (type === 'reset') {
            const event = parseChangeEvent({ type, ...payload });
            if (!event) continue;
            lastCursor = event.cursor ?? 0;
            publishChange(event);
            if (changeChannel && canShareConnection())
              changeChannel.postMessage({ source: 'cospace', event });
          } else if (
            (type === 'tree.changed' || type === 'changed' || type === 'document.changed') &&
            id &&
            Number.isSafeInteger(Number(id))
          ) {
            const cursor = Number(id);
            if (cursor > lastCursor) {
              // The Host names document events `document.changed`; other
              // transports use the contract's `changed`. Normalize before
              // parsing so both feeds reach subscribers.
              const event = parseChangeEvent({
                ...payload,
                type: type === 'tree.changed' ? 'tree.changed' : 'changed',
                cursor,
              });
              if (!event) continue;
              lastCursor = cursor;
              publishChange(event);
              if (changeChannel && canShareConnection())
                changeChannel.postMessage({ source: 'cospace', event });
            }
          }
        }
      }
      await reader.cancel().catch(() => {});
      if (!signal.aborted) setConnectionState('disconnected');
    } catch (_error) {
      if (!signal.aborted) setConnectionState('disconnected');
    }
    if (signal.aborted || !changeSubscribers.size) break;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, 1000 + Math.random() * 1000);
      signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });
  }
}

export function subscribeDocumentChanges(
  listener: (event: ReviewChangeEvent) => void,
  onStatus?: (status: ConnectionState) => void,
): () => void {
  const subscription = { listener, onStatus };
  changeSubscribers.add(subscription);
  onStatus?.(connectionState);
  const start = () => {
    if (
      reconnectTask ||
      !changeSubscribers.size ||
      (typeof document !== 'undefined' && document.visibilityState === 'hidden')
    )
      return;
    changeController = new AbortController();
    const signal = changeController.signal;
    const run = async () => {
      if (!canShareConnection()) return consumeEvents(signal);
      try {
        return await navigator.locks.request(
          'cospace-document-change-stream-v1',
          { mode: 'exclusive', signal },
          () => consumeEvents(signal),
        );
      } catch (_error) {
        if (signal.aborted) return;
        return consumeEvents(signal);
      }
    };
    reconnectTask = run()
      .catch((_error) => {
        if (!signal.aborted) setConnectionState('disconnected');
      })
      .finally(() => {
        reconnectTask = null;
        changeController = null;
        if (changeSubscribers.size) start();
      });
  };
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') {
      changeController?.abort();
      setConnectionState('idle', false);
    } else start();
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
  start();
  return () => {
    if (typeof document !== 'undefined')
      document.removeEventListener('visibilitychange', onVisibility);
    changeSubscribers.delete(subscription);
    if (!changeSubscribers.size) changeController?.abort();
  };
}

/** Map a non-JSON Host rejection to the code the UI localizes. */
function rejectionCode(status: number): string {
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 503) return 'UNAVAILABLE';
  return 'REQUEST_FAILED';
}

export function api<K extends ReviewApiMethod>(
  method: K,
  args?: ReviewApiRequestMap[K],
  options?: { signal?: AbortSignal },
): Promise<ReviewApiResultMap[K]>;
export function api(
  method: 'getUser',
  args?: Record<string, unknown>,
  options?: { signal?: AbortSignal },
): Promise<UserIdentity | null>;
export function api(
  method: 'sendComments',
  args: Record<string, unknown>,
  options?: { signal?: AbortSignal },
): Promise<SendCommentsResult>;
export function api(
  method: 'repairStorage',
  args?: Record<string, unknown>,
  options?: { signal?: AbortSignal },
): Promise<StorageRepairResult>;
export async function api(
  method: string,
  args: Record<string, unknown> = {},
  options: { signal?: AbortSignal } = {},
): Promise<unknown> {
  const requestId = newRequestId();
  const started = performance.now();
  const operationId = validRequestId(args?.operationId) ? args.operationId : undefined;
  let response;
  try {
    response = await fetch(COSPACE_API_PATH, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(requestId ? { 'x-cospace-request-id': requestId } : {}),
      },
      body: JSON.stringify({ method, args }),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    if (!options.signal?.aborted)
      browserDiagnostic('request.failure', {
        level: 'warn',
        requestId,
        operationId,
        operation: safeOperation(method),
        errorCode: 'REQUEST_FAILED',
        faultDomain: 'external',
        outcome: 'failure',
        durationMs: Math.round(performance.now() - started),
      });
    if (error && typeof error === 'object') {
      try {
        Object.assign(error, { requestId, code: 'REQUEST_FAILED' });
      } catch {}
    }
    throw error;
  }
  // Host admission answers a rejected request with plain text, not the API's
  // JSON envelope; parse once so the caller still receives an explicit code.
  const text = await response.text();
  let body: unknown = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  const envelope = isRecord(body) ? body : null;
  const responseError = envelope && isRecord(envelope.error) ? envelope.error : undefined;
  if (!response.ok || responseError) {
    const error = responseError ?? {
      code: rejectionCode(response.status),
      message: text || `HTTP ${response.status}`,
    };
    // This transport only ever talks to the CoSpace host route, whose method
    // table ships with the plugin. "Unknown method" therefore means the host
    // (or a service it forwards to) comes from a different build than this
    // page — typically a workspace-linked plugin rebuilt but not reloaded.
    // Surface an actionable reload instead of an operator-level code.
    const hostCode = typeof error.code === 'string' ? error.code : null;
    const code = hostCode === 'METHOD_NOT_FOUND' ? 'HOST_OUTDATED' : hostCode;
    browserDiagnostic('request.failure', {
      level: 'warn',
      requestId,
      operationId,
      operation: safeOperation(method),
      errorCode: safeErrorCode({ code }),
      faultDomain: safeFaultDomain(error),
      outcome: 'failure',
      durationMs: Math.round(performance.now() - started),
    });
    const errorMessage = typeof error.message === 'string' ? error.message : 'Request failed';
    throw Object.assign(new Error(errorMessage), error, {
      code,
      hostCode,
      requestId,
    });
  }
  if (body === null) {
    browserDiagnostic('request.failure', {
      level: 'warn',
      requestId,
      operationId,
      operation: safeOperation(method),
      errorCode: 'REQUEST_FAILED',
      faultDomain: 'edge',
      outcome: 'failure',
    });
    throw Object.assign(new Error('Request failed'), { code: 'REQUEST_FAILED', requestId });
  }
  const result = envelope?.result;
  const resultRecord = isRecord(result) ? result : undefined;
  if (resultRecord?.status === 'conflicted' || resultRecord?.status === 'already_decided')
    browserDiagnostic('request.complete', {
      level: 'info',
      requestId,
      operationId,
      operation: safeOperation(method),
      outcome: 'rejected',
      errorCode: 'DECISION_CONFLICT',
      faultDomain: 'core',
    });
  if (method === 'getUser') return parseUserIdentity(result);
  if (method === 'sendComments') return parseSendCommentsResult(result);
  if (method === 'repairStorage') return parseStorageRepairResult(result);
  return result;
}
