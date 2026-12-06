/** Browser transport to the CoSpace Host HTTP route; every surface shares it. */
import { COSPACE_API_PATH, COSPACE_EVENTS_PATH } from './http-handler.js';
import { safeErrorCode, safeFaultDomain, safeOperation, validRequestId } from '../diagnostics/src/index.js';
import { browserDiagnostic, newRequestId } from '../diagnostics/src/browser.js';

const changeSubscribers = new Set();
let changeController = null;
let reconnectTask = null;
let lastCursor = 0;
let eventRuntimeId = null;
let connectionState = 'idle';
// The cross-tab channel is only usable together with the Web Locks guard; not
// creating it under Node keeps module import free of open handles.
const canShareChannel = typeof window !== 'undefined' && typeof BroadcastChannel === 'function' && Boolean(navigator.locks?.request);
const changeChannel = canShareChannel ? new BroadcastChannel('cospace-document-changes-v1') : null;
const canShareConnection = () => Boolean(changeChannel && typeof navigator !== 'undefined' && navigator.locks?.request);
const setConnectionState = (state, broadcast = true) => { if (connectionState === state) return; connectionState = state; browserDiagnostic('stream.state', { outcome: state }); for (const item of changeSubscribers) item.onStatus?.(state); if (broadcast && canShareConnection()) changeChannel.postMessage({ source: 'cospace', state }); };
const publishChange = event => { for (const item of changeSubscribers) { try { item.listener(event); } catch {} } };
if (changeChannel) changeChannel.onmessage = ({ data }) => {
  if (!canShareConnection() || data?.source !== 'cospace') return;
  if (data.state) setConnectionState(data.state, false);
  if (data.event) {
    if (data.event.runtimeId && eventRuntimeId && data.event.runtimeId !== eventRuntimeId) lastCursor = 0;
    if (data.event.runtimeId) eventRuntimeId = data.event.runtimeId;
    if (Number.isSafeInteger(data.event.cursor)) lastCursor = Math.max(lastCursor, data.event.cursor);
    publishChange(data.event);
  }
};

async function consumeEvents(signal) {
  while (!signal.aborted && changeSubscribers.size && (typeof document === 'undefined' || document.visibilityState !== 'hidden')) {
    setConnectionState('connecting');
    try {
      const response = await fetch(`${COSPACE_EVENTS_PATH}?after=${lastCursor}&runtimeId=${encodeURIComponent(eventRuntimeId || '')}`, { signal, cache: 'no-store' });
      if (!response.ok || !response.body) throw new Error(`Event stream failed: ${response.status}`);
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
          const frame = buffer.slice(0, boundary).replaceAll('\r', ''); buffer = buffer.slice(boundary + 2);
          type = 'message'; id = '';
          let data = '';
          for (const line of frame.split('\n')) {
            if (line.startsWith('event:')) type = line.slice(6).trim();
            else if (line.startsWith('id:')) id = line.slice(3).trim();
            else if (line.startsWith('data:')) data += line.slice(5).trim();
          }
          if (!data) continue;
          let payload; try { payload = JSON.parse(data); } catch { continue; }
          if (type === 'ready') {
            const changedRuntime = Boolean(eventRuntimeId && payload.runtimeId !== eventRuntimeId);
            if (changedRuntime) { lastCursor = 0; const reset = { type: 'reset', runtimeId: payload.runtimeId }; publishChange(reset); if (canShareConnection()) changeChannel.postMessage({ source: 'cospace', event: reset }); }
            eventRuntimeId = payload.runtimeId;
            if (!changedRuntime) lastCursor = Math.max(lastCursor, payload.cursor || 0);
            const event = { type: 'ready', ...payload }; publishChange(event); if (canShareConnection()) changeChannel.postMessage({ source: 'cospace', event });
          } else if (type === 'reset') {
            lastCursor = payload.cursor || 0;
            const event = { type: 'reset', ...payload }; publishChange(event); if (canShareConnection()) changeChannel.postMessage({ source: 'cospace', event });
          } else if (id && Number.isSafeInteger(Number(id))) {
            const cursor = Number(id);
            if (cursor > lastCursor) { lastCursor = cursor; const event = { type: type === 'tree.changed' ? 'tree.changed' : 'changed', ...payload, cursor }; publishChange(event); if (canShareConnection()) changeChannel.postMessage({ source: 'cospace', event }); }
          }
        }
      }
      await reader.cancel().catch(() => {});
      if (!signal.aborted) setConnectionState('disconnected');
    } catch (error) {
      if (!signal.aborted) setConnectionState('disconnected');
    }
    if (signal.aborted || !changeSubscribers.size) break;
    await new Promise(resolve => { const timer = setTimeout(resolve, 1000 + Math.random() * 1000); signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true }); });
  }
}

export function subscribeDocumentChanges(listener, onStatus) {
  const subscription = { listener, onStatus };
  changeSubscribers.add(subscription);
  onStatus?.(connectionState);
  const start = () => {
    if (reconnectTask || !changeSubscribers.size || (typeof document !== 'undefined' && document.visibilityState === 'hidden')) return;
    changeController = new AbortController();
    const signal = changeController.signal;
    const run = async () => {
      if (!canShareConnection()) return consumeEvents(signal);
      try { return await navigator.locks.request('cospace-document-change-stream-v1', { mode: 'exclusive', signal }, () => consumeEvents(signal)); }
      catch (error) { if (signal.aborted) return; return consumeEvents(signal); }
    };
    reconnectTask = run().catch(error => { if (!signal.aborted) setConnectionState('disconnected'); }).finally(() => {
      reconnectTask = null; changeController = null;
      if (changeSubscribers.size) start();
    });
  };
  const onVisibility = () => {
    if (document.visibilityState === 'hidden') { changeController?.abort(); setConnectionState('idle', false); }
    else start();
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);
  start();
  return () => { if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility); changeSubscribers.delete(subscription); if (!changeSubscribers.size) changeController?.abort(); };
}

/** Map a non-JSON Host rejection to the code the UI localizes. */
function rejectionCode(status) {
  if (status === 401) return 'UNAUTHORIZED';
  if (status === 403) return 'FORBIDDEN';
  if (status === 503) return 'UNAVAILABLE';
  return 'REQUEST_FAILED';
}

export async function api(method, args = {}, options = {}) {
  const requestId = newRequestId();
  const started = performance.now();
  const operationId = validRequestId(args?.operationId) ? args.operationId : undefined;
  let response;
  try { response = await fetch(COSPACE_API_PATH, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(requestId ? { 'x-cospace-request-id': requestId } : {}) },
    body: JSON.stringify({ method, args }),
    ...(options.signal ? { signal: options.signal } : {}),
  }); } catch (error) {
    if (!options.signal?.aborted) browserDiagnostic('request.failure', { level: 'warn', requestId, operationId, operation: safeOperation(method), errorCode: 'REQUEST_FAILED', faultDomain: 'external', outcome: 'failure', durationMs: Math.round(performance.now() - started) });
    if (error && typeof error === 'object') { try { error.requestId = requestId; error.code = 'REQUEST_FAILED'; } catch {} }
    throw error;
  }
  // Host admission answers a rejected request with plain text, not the API's
  // JSON envelope; parse once so the caller still receives an explicit code.
  const text = await response.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!response.ok || body?.error) {
    const error = body?.error ?? { code: rejectionCode(response.status), message: text || `HTTP ${response.status}` };
    // This transport only ever talks to the CoSpace host route, whose method
    // table ships with the plugin. "Unknown method" therefore means the host
    // (or a service it forwards to) comes from a different build than this
    // page — typically a workspace-linked plugin rebuilt but not reloaded.
    // Surface an actionable reload instead of an operator-level code.
    const hostCode = typeof error.code === 'string' ? error.code : null;
    const code = hostCode === 'METHOD_NOT_FOUND' ? 'HOST_OUTDATED' : hostCode;
    browserDiagnostic('request.failure', { level: 'warn', requestId, operationId, operation: safeOperation(method), errorCode: safeErrorCode({ code }), faultDomain: safeFaultDomain(error), outcome: 'failure', durationMs: Math.round(performance.now() - started) });
    throw Object.assign(new Error(error.message || 'Request failed'), error, { code, hostCode, requestId });
  }
  if (body === null) {
    browserDiagnostic('request.failure', { level: 'warn', requestId, operationId, operation: safeOperation(method), errorCode: 'REQUEST_FAILED', faultDomain: 'edge', outcome: 'failure' });
    throw Object.assign(new Error('Request failed'), { code: 'REQUEST_FAILED', requestId });
  }
  if (body.result?.status === 'conflicted' || body.result?.status === 'already_decided') browserDiagnostic('request.complete', { level: 'info', requestId, operationId, operation: safeOperation(method), outcome: 'rejected', errorCode: 'DECISION_CONFLICT', faultDomain: 'core' });
  return body.result;
}
