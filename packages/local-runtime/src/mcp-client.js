import { randomUUID } from 'node:crypto';
import { createDiagnostics, safeErrorCode, safeOperation, validRequestId } from '../../diagnostics/src/index.js';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { SkillCatalog, memorySkillFiles } from '@modelcontextprotocol/server/ext/skills';
import { createMcpServer } from '../../transport-mcp/server.js';
import { syncWorkBuddySkill } from './workbuddy-skill-sync.js';
import { LOCAL_PROTOCOL_VERSION, LOCAL_PROTOCOL_VERSION_HEADER } from './paths.js';
import { verifyEndpointIdentity } from './endpoint-identity.js';

const embeddedSkill = typeof __COSPACE_REVIEW_SKILL__ === 'undefined' ? '' : __COSPACE_REVIEW_SKILL__;

async function remoteCall(endpoint, method, args, log = () => {}) {
  const { url, rpcToken } = endpoint;
  if (endpoint.runtimeId && endpoint.instanceId) await verifyEndpointIdentity(endpoint);
  const requestId = randomUUID(); const started = performance.now(); const operationId = validRequestId(args?.operationId) ? args.operationId : undefined;
  return fetch(`${url.replace(/\/$/, '')}/__cospace/mcp/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': rpcToken, 'x-cospace-request-id': requestId, [LOCAL_PROTOCOL_VERSION_HEADER]: String(LOCAL_PROTOCOL_VERSION) },
    body: JSON.stringify({ method, args }),
    signal: AbortSignal.timeout(15000),
  }).catch(() => { throw Object.assign(new Error('CoSpace local service is unavailable; the operation result may be unknown.'), { code: 'LOCAL_SERVER_UNAVAILABLE', transportFailure: true }); }).then(async response => {
    if (response.status === 404 || response.status === 503) throw Object.assign(new Error('CoSpace local service is unavailable; the operation result may be unknown.'), { code: 'LOCAL_SERVER_UNAVAILABLE', transportFailure: true });
    const body = await response.json().catch(() => { throw Object.assign(new Error('CoSpace local service response was interrupted; the operation result may be unknown.'), { code: 'LOCAL_SERVER_UNAVAILABLE', transportFailure: true }); });
    if (!response.ok || body.error) throw Object.assign(new Error(body.error?.message || 'Local Server request failed'), body.error || { code: 'LOCAL_SERVER_REQUEST_FAILED' });
    log('request.complete', { requestId, operationId, operation: safeOperation(method), outcome: 'success', durationMs: Math.round(performance.now() - started) });
    return body.result;
  }).catch(error => { log('request.failure', { level: 'warn', requestId, operationId, operation: safeOperation(method), outcome: 'failure', errorCode: safeErrorCode(error), durationMs: Math.round(performance.now() - started) }); throw error; });
}

async function sessionRequest(endpoint, action, id) {
  if (endpoint.runtimeId && endpoint.instanceId) await verifyEndpointIdentity(endpoint);
  const response = await fetch(`${endpoint.url.replace(/\/$/, '')}/__cospace/mcp/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': endpoint.rpcToken, [LOCAL_PROTOCOL_VERSION_HEADER]: String(LOCAL_PROTOCOL_VERSION) },
    body: JSON.stringify({ action, id }),
    signal: AbortSignal.timeout(3000),
  });
  if (response.status === 404 || response.status === 409) {
    throw Object.assign(new Error('The running CoSpace service does not support the required MCP session protocol.'), { code: 'LOCAL_SERVER_PROTOCOL_MISMATCH' });
  }
  const body = await response.json();
  if (!response.ok || body.error) throw Object.assign(new Error(body.error?.message || 'Local Server session failed'), body.error || { code: 'LOCAL_SERVER_SESSION_FAILED' });
  return body.result;
}

export function createRemoteServices(endpoint, log, callRemote) {
  const call = callRemote || ((method, args) => remoteCall(endpoint, method, args, log));
  return {
    space: {
      createDocument: args => call('createDocument', args),
      readDocument: id => call('readDocument', { id }),
      propose: args => call('propose', args),
      proposeWithComment: args => call('proposeWithComment', args),
      proposeBatch: args => call('proposeBatch', args),
      listSuggestions: (id, status) => call('listSuggestions', { id, status }),
      listComments: id => call('listComments', { id }),
    },
    collaboration: { readInstructions: docId => call('readInstructions', { docId }) },
  };
}

export async function startStdioMcp(endpoint, { packageVersion = endpoint?.version || '0.0.0', blockedError, transport: suppliedTransport, idleTimeoutMs = Number(process.env.COSPACE_MCP_IDLE_TIMEOUT_MS || 0), recoverEndpoint, heartbeatIntervalMs = 20_000 } = {}) {
  let connectedEndpoint = blockedError ? null : endpoint;
  let toolBlock = blockedError;
  if ((!connectedEndpoint && !blockedError) || (connectedEndpoint && (!connectedEndpoint.url || !connectedEndpoint.rpcToken))) throw new TypeError('A ready Local Server endpoint or a compatibility block is required');
  const log = createDiagnostics({ host: 'local', component: 'mcp', runtimeId: randomUUID(), appVersion: packageVersion, sink: record => process.stderr.write(`${JSON.stringify(record)}\n`) });
  if (embeddedSkill) await syncWorkBuddySkill(embeddedSkill).catch(() => log('mcp.skill.failure', { level: 'warn', errorCode: 'INTERNAL_ERROR' }));
  let sessionId = connectedEndpoint ? randomUUID() : null;
  if (connectedEndpoint) {
    try { await sessionRequest(connectedEndpoint, 'open', sessionId); }
    catch (error) {
      if (error.code !== 'LOCAL_SERVER_PROTOCOL_MISMATCH') throw error;
      connectedEndpoint = null;
      sessionId = null;
      toolBlock = Object.assign(new Error('CoSpace is blocked because the running Local Server protocol is incompatible. Update or restart CoSpace with a compatible package, then reconnect the Agent.'), { code: 'LOCAL_SERVER_PROTOCOL_MISMATCH' });
    }
  }
  let released = false;
  let recovery;
  const recover = failed => {
    if (released || typeof recoverEndpoint !== 'function') throw Object.assign(new Error('CoSpace local service is unavailable; reconnect the Agent.'), { code: 'LOCAL_SERVER_UNAVAILABLE' });
    if (failed !== connectedEndpoint) return Promise.resolve(connectedEndpoint);
    return recovery ??= (async () => {
      const next = await recoverEndpoint();
      if (released) throw Object.assign(new Error('MCP connection is closing.'), { code: 'LOCAL_SERVER_UNAVAILABLE' });
      const ready = { ...next, url: next.url || `http://${next.host}:${next.port}/` };
      await sessionRequest(ready, 'open', sessionId);
      if (released) { void sessionRequest(ready, 'close', sessionId).catch(() => {}); throw Object.assign(new Error('MCP connection is closing.'), { code: 'LOCAL_SERVER_UNAVAILABLE' }); }
      connectedEndpoint = ready;
      return ready;
    })().finally(() => { recovery = null; });
  };
  const safeToRetry = (method, args) => ['readDocument', 'readInstructions', 'listSuggestions', 'listComments'].includes(method)
    || (['createDocument', 'propose', 'proposeWithComment'].includes(method) && typeof args?.operationId === 'string' && args.operationId.length > 0)
    || (method === 'proposeBatch' && Array.isArray(args?.suggestions) && args.suggestions.length > 0 && args.suggestions.every(item => typeof item.operationId === 'string' && item.operationId.length > 0));
  const callRemote = async (method, args) => {
    const current = connectedEndpoint;
    try { return await remoteCall(current, method, args, log); }
    catch (error) {
      if (!error.transportFailure || typeof recoverEndpoint !== 'function') throw error;
      const next = await recover(current);
      if (!safeToRetry(method, args)) throw Object.assign(new Error('The request result is unknown; check its result before retrying.'), { code: 'LOCAL_SERVER_UNAVAILABLE' });
      return remoteCall(next, method, args, log);
    }
  };
  const { space, collaboration } = connectedEndpoint ? createRemoteServices(connectedEndpoint, log, callRemote) : { space: {}, collaboration: {} };
  const skillCatalog = embeddedSkill ? await SkillCatalog.load(memorySkillFiles({ 'cospace-review/SKILL.md': embeddedSkill })) : null;
  let idleTimer;
  let activeRequests = 0;
  let closing;
  let release;
  const armIdleTimer = () => {
    clearTimeout(idleTimer);
    if (idleTimeoutMs > 0 && activeRequests === 0) {
      idleTimer = setTimeout(() => { void close(); }, idleTimeoutMs);
      idleTimer.unref?.();
    }
  };
  const transport = suppliedTransport ?? new StdioServerTransport();
  const handle = serveStdio(() => {
    const server = createMcpServer(space, collaboration, {
      ...(connectedEndpoint ? { reviewUrl: () => connectedEndpoint.url } : {}),
      serverVersion: packageVersion,
      ...(connectedEndpoint?.pluginBehind ? { versionNotice: `The connected CoSpace service (${connectedEndpoint.version}) is newer than this MCP package (${packageVersion}), but the protocol is compatible. Continue using the tools and advise the user to update the CoSpace package when convenient.` } : {}),
      ...(toolBlock ? { toolCallGuard: () => toolBlock } : {}),
      skillCatalog,
      onRequestStart: () => { activeRequests++; clearTimeout(idleTimer); },
      onRequestEnd: () => { activeRequests = Math.max(0, activeRequests - 1); if (activeRequests === 0) armIdleTimer(); },
    });
    server.server.onclose = () => release?.();
    return server;
  }, { transport });
  armIdleTimer();
  let heartbeatFailed = false;
  const heartbeat = connectedEndpoint ? setInterval(() => { const current = connectedEndpoint; void sessionRequest(current, 'heartbeat', sessionId).catch(error => { if (error.code === 'INVALID_SESSION') return sessionRequest(current, 'open', sessionId); if (typeof recoverEndpoint === 'function' && (error.transportFailure || error instanceof TypeError || error.name === 'TimeoutError')) return recover(current); throw error; }).then(() => { if (heartbeatFailed) { heartbeatFailed = false; log('mcp.heartbeat.recovered'); } }).catch(() => { if (!heartbeatFailed) { heartbeatFailed = true; log('mcp.heartbeat.failure', { level: 'warn', errorCode: 'LOCAL_SERVER_SESSION_FAILED' }); } }); }, heartbeatIntervalMs) : null;
  heartbeat?.unref?.();
  release = () => {
    if (released) return;
    released = true;
    clearInterval(heartbeat);
    clearTimeout(idleTimer);
    process.stdin.off('end', close);
    if (connectedEndpoint) void sessionRequest(connectedEndpoint, 'close', sessionId).catch(() => {});
  };
  const close = () => closing ??= handle.close().catch(() => {}).finally(release);
  process.stdin.once('end', close);
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  return { close };
}
