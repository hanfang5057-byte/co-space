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

export async function startStdioMcp(endpoint, { packageVersion = endpoint?.version || '0.0.0', blockedError, transport: suppliedTransport, recoverEndpoint } = {}) {
  let connectedEndpoint = blockedError ? null : endpoint;
  let toolBlock = blockedError;
  if ((!connectedEndpoint && !blockedError) || (connectedEndpoint && (!connectedEndpoint.url || !connectedEndpoint.rpcToken))) throw new TypeError('A ready Local Server endpoint or a compatibility block is required');
  const log = createDiagnostics({ host: 'local', component: 'mcp', runtimeId: randomUUID(), appVersion: packageVersion, sink: record => process.stderr.write(`${JSON.stringify(record)}\n`) });
  if (embeddedSkill && (process.env.COSPACE_AGENT ?? 'workbuddy') === 'workbuddy') await syncWorkBuddySkill(embeddedSkill).catch(() => log('mcp.skill.failure', { level: 'warn', errorCode: 'INTERNAL_ERROR' }));
  let released = false;
  let recovery;
  const recover = failed => {
    if (released || typeof recoverEndpoint !== 'function') throw Object.assign(new Error('CoSpace local service is unavailable; reconnect the Agent.'), { code: 'LOCAL_SERVER_UNAVAILABLE' });
    if (failed !== connectedEndpoint) return Promise.resolve(connectedEndpoint);
    return recovery ??= (async () => {
      const next = await recoverEndpoint();
      if (released) throw Object.assign(new Error('MCP connection is closing.'), { code: 'LOCAL_SERVER_UNAVAILABLE' });
      const ready = { ...next, url: next.url || `http://${next.host}:${next.port}/` };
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
  let closing;
  let release;
  const transport = suppliedTransport ?? new StdioServerTransport();
  const handle = serveStdio(() => {
    const server = createMcpServer(space, collaboration, {
      ...(connectedEndpoint ? { reviewUrl: () => connectedEndpoint.url } : {}),
      serverVersion: packageVersion,
      ...(connectedEndpoint?.pluginBehind ? { versionNotice: `The connected CoSpace service (${connectedEndpoint.version}) is newer than this MCP package (${packageVersion}), but the protocol is compatible. Continue using the tools and advise the user to update the CoSpace package when convenient.` } : {}),
      ...(toolBlock ? { toolCallGuard: () => toolBlock } : {}),
      skillCatalog,
    });
    server.server.onclose = () => release?.();
    return server;
  }, { transport });
  release = () => {
    if (released) return;
    released = true;
    process.stdin.off('end', close);
  };
  const close = () => closing ??= handle.close().catch(() => {}).finally(release);
  process.stdin.once('end', close);
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
  return { close };
}
