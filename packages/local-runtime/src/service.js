import { acquireServiceOwnership } from './ownership.js';
import { createDiagnostics, safeErrorCode, safeOperation, validRequestId } from '../../diagnostics/src/index.js';
import { existsSync } from 'node:fs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdir, readFile, writeFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { CollaborationStore } from '../../review-core/src/collaboration-store.js';
import { SpaceService } from '../../review-core/src/space-service.js';
import { createHostApi } from '../../host-api/src/index.js';
import { createHttpHandler } from '../../transport-http/http-handler.js';
import { createChangeStreamHandler } from '../../transport-http/change-stream.js';
import { endpointFile, LOCAL_PROTOCOL_VERSION, LOCAL_PROTOCOL_VERSION_HEADER, secretFile } from './paths.js';
import { readPreferredPort, rememberPreferredPort } from './port-preference.js';
import { readDataLayout, DATA_LAYOUT_VERSION } from '../../review-core/src/data-layout.js';

const MAX_RPC_BODY = 1024 * 1024;
const MCP_SESSION_TTL_MS = 60_000;
const UI_SESSION_TTL_MS = 90_000;
const json = (res, status, body) => {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
};
const protocolMatches = req => req.headers[LOCAL_PROTOCOL_VERSION_HEADER] === String(LOCAL_PROTOCOL_VERSION);
const rejectProtocolMismatch = res => json(res, 409, { error: { code: 'LOCAL_SERVER_PROTOCOL_MISMATCH', message: `Client protocol is incompatible with Local Server protocol ${LOCAL_PROTOCOL_VERSION}. Update or restart the client.` } });

async function readJsonBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_RPC_BODY) throw Object.assign(new Error('请求过大'), { code: 'LIMIT_EXCEEDED' });
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function loadSecrets(runtimeHome) {
  const file = secretFile(runtimeHome);
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const secrets = { uiToken: randomBytes(32).toString('base64url'), rpcToken: randomBytes(32).toString('base64url') };
    await writeFile(file, `${JSON.stringify(secrets)}\n`, { mode: 0o600, flag: 'wx' });
    return secrets;
  }
}

/**
 * Content identity of the installed runtime that is about to serve requests.
 *
 * It is derived from the marker written by the installer, so a daemon and a
 * caller that installed the same bytes always agree, and a daemon whose assets
 * were replaced under it can be told apart from the build it claims to be.
 */
async function readRuntimeBuildId(versionHome) {
  try {
    const marker = JSON.parse(await readFile(path.join(versionHome, 'runtime.json'), 'utf8'));
    if (!marker?.hashes || typeof marker.hashes !== 'object') return null;
    return createHash('sha256').update(JSON.stringify(marker.hashes)).digest('hex').slice(0, 12);
  } catch { return null; }
}

async function dispatchMcp(space, collaboration, method, args = {}) {
  switch (method) {
    case 'createDocument': return space.createDocument({ content: args.content, title: args.title, operationId: args.operationId, parentId: args.parentId ?? null, baseTreeRevision: args.baseTreeRevision });
    case 'getTreeSnapshot': return space.getTreeSnapshot();
    case 'createFolder': return space.createFolder({ parentId: args.parentId ?? null, name: args.name, baseTreeRevision: args.baseTreeRevision, operationId: args.operationId });
    case 'moveNode': return space.moveNode(args);
    case 'deleteFolder': return space.deleteFolder(args);
    case 'renameFolder': return space.renameFolder(args);
    case 'readDocument': return space.readDocument(args.id);
    case 'propose': return space.propose(args);
    case 'proposeWithComment': return space.proposeWithComment(args);
    case 'proposeBatch': return space.proposeBatch(args);
    case 'listSuggestions': return space.listSuggestions(args.id, args.status || 'all');
    case 'listComments': return space.listComments(args.id);
    case 'readInstructions': return collaboration.readInstructions(args.docId);
    case 'saveInstructions': return collaboration.saveInstructions(args);
    case 'listSpaces': return space.listSpaces();
    case 'listDocuments': return space.listDocuments();
    case 'getDocumentSummaries': return space.getDocumentSummaries();
    case 'readCollaboration': return collaboration.readInstructions(args.docId);
    case 'deleteDocument': return space.deleteDocument(args.docId);
    case 'decide': return space.decide(args);
    case 'decideBatch': return space.decideBatch(args.decisions);
    case 'updateContent': return space.updateContent(args);
    case 'createComment': return space.createComment(args);
    case 'deleteComment': return space.deleteComment(args);
    case 'completeCommentProcessing': return space.completeCommentProcessing(args);
    case 'linkCommentSuggestion': return space.linkCommentSuggestion(args);
    case 'findSend': return space.findSend(args.id);
    case 'prepareSend': return space.prepareSend(args);
    case 'finishSend': return space.finishSend(args);
    case 'getDocumentRevision': return space.getDocumentRevision(args.id);
    case 'getChangesAfter': return space.getChangesAfter(args.cursor);
    default: {
      const requested = typeof method === 'string' && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(method) ? method : null;
      throw Object.assign(new Error('未知 MCP 操作'), { code: 'METHOD_NOT_FOUND', details: requested ? { method: requested } : undefined });
    }
  }
}

async function startOwnedLocalService({ dataHome, runtimeHome, versionHome, version = '0.0.0', beforeAdvertise, host = '127.0.0.1', port, fallbackPort = false, mcpSessionTtlMs = MCP_SESSION_TTL_MS, uiSessionTtlMs = UI_SESSION_TTL_MS, sessionSweepIntervalMs = 20_000, daemonIdleTimeoutMs = Number(process.env.COSPACE_DAEMON_IDLE_TIMEOUT_MS || 5 * 60_000), releaseGraceMs = Number(process.env.COSPACE_DAEMON_RELEASE_GRACE_MS || 45_000), allowMigration = true, diagnostics } = {}) {
  if (!dataHome || !runtimeHome || !versionHome) throw new TypeError('dataHome, runtimeHome, and versionHome are required');
  await Promise.all([
    mkdir(dataHome, { recursive: true, mode: 0o700 }),
    mkdir(runtimeHome, { recursive: true, mode: 0o700 }),
  ]);
  const databaseLog = createDiagnostics({ ...diagnostics, host: 'local', component: 'database', runtimeId: diagnostics?.runtimeId || randomUUID(), appVersion: version });
  let existingLayout;
  try {
    existingLayout = readDataLayout(dataHome);
    if (existingLayout > DATA_LAYOUT_VERSION) throw Object.assign(new Error('CoSpace data was created by an incompatible newer runtime'), { code: 'DATA_LAYOUT_MISMATCH' });
    // A layout upgrade strands every older installed build, so it only happens
    // when the host explicitly allows it (single-build deployment or an
    // explicit `service upgrade`); the migration itself takes a backup.
    if (existsSync(path.join(dataHome, 'review.sqlite')) && existingLayout < DATA_LAYOUT_VERSION && allowMigration === false) throw Object.assign(new Error('CoSpace data needs a layout upgrade before this runtime can open it'), { code: 'DATA_LAYOUT_MIGRATION_REQUIRED', details: { dataLayoutVersion: existingLayout } });
    databaseLog('database.open', { outcome: 'success', dataLayoutVersion: existingLayout });
  } catch (error) { databaseLog('database.failure', { level: 'error', outcome: 'failure', errorCode: safeErrorCode(error) }); throw error; }
  let space, collaboration, api, server, sessionTimer;
  try {
  const secrets = await loadSecrets(runtimeHome);
  space = new SpaceService(dataHome, { diagnostics: databaseLog });
  collaboration = new CollaborationStore(dataHome, { diagnostics: databaseLog });
  space.markInterruptedUnknown();
  api = createHostApi({ home: dataHome, space, collaboration, markInterrupted: false });
  const log = createDiagnostics({ ...diagnostics, host: 'local', component: 'http', runtimeId: diagnostics?.runtimeId || randomUUID(), appVersion: version });
  const streamLog = createDiagnostics({ ...diagnostics, host: 'local', component: 'sse', runtimeId: diagnostics?.runtimeId || randomUUID(), appVersion: version });
  let lastAuthRejection = 0, authRejections = 0;
  const rejectedAuth = () => {
    authRejections++;
    if (Date.now() - lastAuthRejection >= 60000) {
      log('request.failure', { level: 'warn', outcome: 'rejected', errorCode: 'FORBIDDEN', count: Math.min(authRejections, 86400000) });
      authRejections = 0; lastAuthRejection = Date.now();
    }
  };
  const uiHandler = createHttpHandler(api, { token: secrets.uiToken, diagnostics: log });
  const eventHandler = createChangeStreamHandler(space, { token: secrets.uiToken, runtimeId: randomUUID(), diagnostics: streamLog });
  const webRoot = path.join(versionHome, 'web');
  const runtimeId = path.basename(runtimeHome);
  const instanceId = randomUUID();
  const buildId = await readRuntimeBuildId(versionHome);
  const mode = version.endsWith('-dev') ? 'dev' : 'prod';
  const mcpSessions = new Map();
  const uiSessions = new Map();
  let stopping = false;
  let inFlight = 0;
  let idleTimer;
  let releaseTimer;
  let releaseIntent;
  let closeService = async () => {};
  const armIdleTimer = () => {
    clearTimeout(idleTimer);
    if (stopping || daemonIdleTimeoutMs <= 0) return;
    idleTimer = setTimeout(() => {
      pruneSessions();
      if (!stopping && !inFlight && !mcpSessions.size && !uiSessions.size) {
        stopping = true;
        void closeService();
      }
    }, daemonIdleTimeoutMs);
    idleTimer.unref?.();
  };
  const pruneSessions = () => {
    let removed = false;
    const expiredBefore = Date.now() - mcpSessionTtlMs;
    for (const [id, touchedAt] of mcpSessions) if (touchedAt < expiredBefore) { mcpSessions.delete(id); removed = true; }
    const expiredUiBefore = Date.now() - uiSessionTtlMs;
    for (const [id, touchedAt] of uiSessions) if (touchedAt < expiredUiBefore) { uiSessions.delete(id); eventHandler.closeSession(id); removed = true; }
    if (removed && !mcpSessions.size && !uiSessions.size && !inFlight) armIdleTimer();
  };
  // A host that is going away (plugin unload, host shutdown) releases the
  // service, so an otherwise idle daemon stops after a short grace instead of
  // the full idle timeout. Attached clients always win: the grace fires only
  // when the daemon is idle, and any session activity cancels it, so another
  // host's work is never interrupted.
  const armReleaseGrace = () => {
    if (stopping || releaseGraceMs <= 0) return false;
    if (releaseTimer) return true;
    releaseTimer = setTimeout(() => {
      releaseTimer = undefined;
      pruneSessions();
      if (!stopping && !inFlight && !mcpSessions.size && !uiSessions.size) {
        const retiring = releaseIntent === 'retire';
        releaseIntent = undefined;
        stopping = true;
        if (retiring) log('service.retire', { outcome: 'success', count: releaseGraceMs });
        void closeService();
      } else log('service.release', { level: 'warn', errorCode: 'ACTIVE_MCP_CLIENTS', outcome: 'rejected' });
    }, releaseGraceMs);
    releaseTimer.unref?.();
    return true;
  };
  const cancelReleaseGrace = () => { if (releaseTimer) { clearTimeout(releaseTimer); releaseTimer = undefined; } releaseIntent = undefined; };
  sessionTimer = setInterval(pruneSessions, sessionSweepIntervalMs);
  sessionTimer.unref?.();
  let endpoint;

  server = createServer(async (req, res) => {
    let counted = false;
    try {
      const expectedHost = endpoint ? `${host}:${endpoint.port}` : null;
      if (!expectedHost || req.headers.host !== expectedHost) { rejectedAuth(); res.writeHead(403); res.end(); return; }
      if (req.method === 'GET' && req.url === '/__cospace/identity') {
        if (req.headers['x-cospace-rpc-token'] !== secrets.rpcToken) { rejectedAuth(); json(res, 403, { error: { code: 'FORBIDDEN' } }); return; }
        json(res, 200, { runtimeId, instanceId }); return;
      }
      if (req.method === 'GET' && req.url === '/__cospace/health') {
        pruneSessions();
        let logStatus = 'unknown';
        try { const value = diagnostics?.status?.(); if (['available', 'unavailable', 'pending'].includes(value)) logStatus = value; } catch {}
        json(res, 200, { ready: !stopping, implementation: 'node', runtimeId, instanceId, version, protocolVersion: LOCAL_PROTOCOL_VERSION, buildId, mode, dataLayoutVersion: DATA_LAYOUT_VERSION, releasePending: Boolean(releaseIntent || releaseTimer), activeMcpClients: mcpSessions.size, activeUiSessions: uiSessions.size, logStatus });
        return;
      }
      if (stopping) { json(res, 503, { error: { code: 'SERVICE_STOPPING', message: 'Service is stopping' } }); return; }
      if (req.method === 'GET' && req.url?.startsWith('/cospace-events')) {
        pruneSessions();
        const sessionId = new URL(req.url, `http://${expectedHost}`).searchParams.get('sessionId');
        if (!sessionId || !uiSessions.has(sessionId)) { rejectedAuth(); res.writeHead(403); res.end(); return; }
        eventHandler(req, res); return;
      }
      inFlight++;
      counted = true;
      if (req.method === 'POST' && req.url === '/__cospace/mcp/session') {
        if (req.headers['x-cospace-rpc-token'] !== secrets.rpcToken) { rejectedAuth(); json(res, 403, { error: { code: 'FORBIDDEN', message: 'Invalid local RPC authorization' } }); return; }
        if (!protocolMatches(req)) { rejectProtocolMismatch(res); return; }
        if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) { json(res, 415, { error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'JSON required' } }); return; }
        const input = await readJsonBody(req);
        pruneSessions();
        if (input.action === 'open' && typeof input.id === 'string' && input.id.length >= 16 && input.id.length <= 128) { mcpSessions.set(input.id, Date.now()); cancelReleaseGrace(); }
        else if (input.action === 'heartbeat' && mcpSessions.has(input.id)) { mcpSessions.set(input.id, Date.now()); cancelReleaseGrace(); }
        else if (input.action === 'close') mcpSessions.delete(input.id);
        else { json(res, 400, { error: { code: 'INVALID_SESSION', message: 'Invalid MCP session action' } }); return; }
        json(res, 200, { result: { activeMcpClients: mcpSessions.size } });
        armIdleTimer();
        return;
      }
      if (req.method === 'POST' && req.url === '/__cospace/ui/session') {
        if (req.headers['x-cospace-token'] !== secrets.uiToken || !req.headers['content-type']?.toLowerCase().startsWith('application/json')) { rejectedAuth(); json(res, 403, { error: { code: 'FORBIDDEN', message: 'Invalid local UI session authorization' } }); return; }
        const input = await readJsonBody(req);
        pruneSessions();
        if (!/^[0-9a-f-]{36}$/i.test(input.id || '')) { json(res, 400, { error: { code: 'INVALID_SESSION', message: 'Invalid UI session id' } }); return; }
        if (input.action === 'open' || input.action === 'heartbeat') { uiSessions.set(input.id, Date.now()); cancelReleaseGrace(); }
        else if (input.action === 'close') { uiSessions.delete(input.id); eventHandler.closeSession(input.id); }
        else { json(res, 400, { error: { code: 'INVALID_SESSION', message: 'Invalid UI session action' } }); return; }
        json(res, 200, { result: { activeUiSessions: uiSessions.size } });
        armIdleTimer();
        return;
      }
      if (req.method === 'POST' && req.url === '/__cospace/mcp/rpc') {
        if (req.headers['x-cospace-rpc-token'] !== secrets.rpcToken || (req.headers.origin && req.headers.origin !== `http://${expectedHost}`)) {
          rejectedAuth();
          json(res, 403, { error: { code: 'FORBIDDEN', message: 'Invalid local RPC authorization' } });
          return;
        }
        if (!protocolMatches(req)) { rejectProtocolMismatch(res); return; }
        if (!req.headers['content-type']?.toLowerCase().startsWith('application/json')) { json(res, 415, { error: { code: 'UNSUPPORTED_MEDIA_TYPE', message: 'JSON required' } }); return; }
        const input = await readJsonBody(req);
        const started = performance.now(); const requestId = validRequestId(req.headers['x-cospace-request-id']) ? req.headers['x-cospace-request-id'] : randomUUID(); const operation = safeOperation(input.method); const operationId = validRequestId(input.args?.operationId) ? input.args.operationId : undefined;
        try {
          const result = await dispatchMcp(space, collaboration, input.method, input.args);
          log('request.complete', { requestId, operationId, operation, outcome: 'success', durationMs: Math.round(performance.now() - started) });
          json(res, 200, { result });
        } catch (error) {
          log('request.failure', { level: 'warn', requestId, operationId, operation, outcome: 'failure', errorCode: safeErrorCode(error), durationMs: Math.round(performance.now() - started) });
          throw error;
        }
        return;
      }
      if (req.method === 'POST' && req.url === '/__cospace/control/stop') {
        if (req.headers['x-cospace-rpc-token'] !== secrets.rpcToken) { rejectedAuth(); json(res, 403, { error: { code: 'FORBIDDEN', message: 'Invalid service authorization' } }); return; }
        let allowActiveUiSessions = false;
        if (req.headers['content-type']?.toLowerCase().startsWith('application/json')) {
          const input = await readJsonBody(req);
          allowActiveUiSessions = input.allowActiveUiSessions === true;
        }
        pruneSessions();
        if (mcpSessions.size > 0 || (!allowActiveUiSessions && uiSessions.size > 0) || inFlight > 1) { log('service.stop.rejected', { level: 'warn', errorCode: 'ACTIVE_MCP_CLIENTS', outcome: 'rejected' }); json(res, 409, { error: { code: 'ACTIVE_MCP_CLIENTS', message: `Cannot stop CoSpace while ${mcpSessions.size} Agent connection(s), ${allowActiveUiSessions ? 0 : uiSessions.size} review page(s), or ${Math.max(0, inFlight - 1)} request(s) are active.` } }); return; }
        stopping = true;
        json(res, 200, { result: { stopping: true } });
        setImmediate(() => { void closeService(); });
        return;
      }
      if (req.method === 'POST' && req.url === '/__cospace/control/release') {
        if (req.headers['x-cospace-rpc-token'] !== secrets.rpcToken) { rejectedAuth(); json(res, 403, { error: { code: 'FORBIDDEN', message: 'Invalid service authorization' } }); return; }
        let intent = 'unload';
        if (req.headers['content-type']?.toLowerCase().startsWith('application/json')) {
          const input = await readJsonBody(req);
          if (input?.intent === 'retire') intent = 'retire';
        }
        pruneSessions();
        const busy = mcpSessions.size > 0 || uiSessions.size > 0 || inFlight > 1;
        if (busy) {
          // A retire request is remembered: the daemon exits once its last
          // client leaves, so an upgrade never interrupts anyone. An unload
          // request simply reports that it could not schedule a stop.
          if (intent === 'retire') releaseIntent = 'retire';
          log('service.release', { level: 'warn', errorCode: 'ACTIVE_MCP_CLIENTS', outcome: 'rejected' });
          json(res, 200, { result: { released: false, pending: intent === 'retire', intent, activeMcpClients: mcpSessions.size, activeUiSessions: uiSessions.size, inFlight: Math.max(0, inFlight - 1) } });
          return;
        }
        releaseIntent = intent;
        const released = armReleaseGrace();
        if (released) log('service.release', { outcome: 'success', count: releaseGraceMs });
        else log('service.release', { level: 'warn', outcome: 'rejected' });
        json(res, 200, { result: { released, pending: false, intent, graceMs: releaseGraceMs, activeMcpClients: 0, activeUiSessions: 0, inFlight: 0 } });
        return;
      }
      if (req.method === 'GET' && new URL(req.url, `http://${expectedHost}`).pathname === '/') {
        let html = await readFile(path.join(webRoot, 'index.html'), 'utf8');
        const uiSessionId = randomBytes(18).toString('hex');
        uiSessions.set(uiSessionId, Date.now());
        html = html.replace('<!--COSPACE_TOKEN-->', `<script>window.__COSPACE_LOCAL_TOKEN__=${JSON.stringify(secrets.uiToken)};window.__COSPACE_UI_SESSION_ID__=${JSON.stringify(uiSessionId)};(()=>{const id=${JSON.stringify(uiSessionId)},token=${JSON.stringify(secrets.uiToken)},base='http://${host}:'+location.port;const send=action=>fetch(base+'/__cospace/ui/session',{method:'POST',headers:{'content-type':'application/json','x-cospace-token':token},body:JSON.stringify({id,action}),keepalive:action==='close'}).catch(()=>{});let timer;const start=()=>{clearInterval(timer);send('open');timer=setInterval(()=>send('heartbeat'),20000)};start();addEventListener('pagehide',()=>{clearInterval(timer);send('close')});addEventListener('pageshow',event=>{if(event.persisted)start()})})()</script>`);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(html);
        return;
      }
      if (req.method === 'GET' && (req.url === '/app.js' || req.url === '/app.css')) {
        const name = req.url.slice(1);
        const content = await readFile(path.join(webRoot, name));
        res.writeHead(200, { 'content-type': name.endsWith('.js') ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8', 'cache-control': 'no-store' });
        res.end(content);
        return;
      }
      if (req.url === '/cospace-api') { await uiHandler(req, res); return; }
      res.writeHead(404); res.end('Not found');
    } catch (error) {
      if (res.headersSent) { res.destroy(error); return; }
      json(res, 400, { error: { code: error.code || 'INVALID_REQUEST', message: error.message || 'Request failed' } });
    } finally {
      if (counted) inFlight--;
      if (!inFlight) { armIdleTimer(); if (releaseIntent === 'retire' && !mcpSessions.size && !uiSessions.size) armReleaseGrace(); }
    }
  });

  const listen = listenPort => new Promise((resolve, reject) => {
    const onError = error => { server.off('listening', onListening); reject(error); };
    const onListening = () => { server.off('error', onError); resolve(); };
    server.once('error', onError); server.once('listening', onListening); server.listen(listenPort, host);
  });
  const persistPreferredPort = port === undefined;
  const preferredPort = persistPreferredPort ? await readPreferredPort(runtimeHome) : null;
  const requestedPort = port ?? preferredPort ?? 0;
  try { await listen(requestedPort); }
  catch (error) {
    if (error.code === 'EADDRINUSE' && (fallbackPort || preferredPort !== null)) await listen(0);
    else throw error;
  }
  await beforeAdvertise?.();
  const address = server.address();
  if (persistPreferredPort) await rememberPreferredPort(runtimeHome, address.port);
  endpoint = { pid: process.pid, runtimeId, instanceId, host, port: address.port, version, protocolVersion: LOCAL_PROTOCOL_VERSION, buildId, mode, dataLayoutVersion: DATA_LAYOUT_VERSION };
  const endpointPath = endpointFile(runtimeHome);
  const tempPath = `${endpointPath}.${process.pid}.tmp`;
  await writeFile(tempPath, `${JSON.stringify(endpoint)}\n`, { mode: 0o600 });
  await rename(tempPath, endpointPath);

  let closing;
  const close = () => closing ??= (async () => {
    stopping = true;
    log('service.stop');
    clearTimeout(idleTimer);
    clearTimeout(releaseTimer);
    releaseIntent = undefined;
    clearInterval(sessionTimer);
    eventHandler.closeAll();
    await new Promise(resolve => {
      server.close(resolve);
      server.closeIdleConnections?.();
    });
    api.close();
    collaboration.close();
    space.close();
    try {
      const current = JSON.parse(await readFile(endpointPath, 'utf8'));
      if (current.instanceId === instanceId) await rm(endpointPath, { force: true });
    } catch {}
  })();
  closeService = () => serviceHandle.close();
  armIdleTimer();
  const serviceHandle = { ...endpoint, url: `http://${host}:${address.port}/`, uiToken: secrets.uiToken, rpcToken: secrets.rpcToken, close };
  return serviceHandle;
  } catch (error) {
    clearInterval(sessionTimer);
    if (server?.listening) await new Promise(resolve => server.close(resolve));
    try { api?.close(); } finally { try { collaboration?.close(); } finally { space?.close(); } }
    throw error;
  }
}

// Ownership covers initialization, database use, and all shutdown cleanup.
export async function startLocalService(options = {}) {
  if (!options.dataHome || !options.runtimeHome || !options.versionHome) throw new TypeError('dataHome, runtimeHome, and versionHome are required');
  const release = await acquireServiceOwnership(options.dataHome);
  let cleanup;
  try {
    cleanup = await options.onOwnershipAcquired?.();
    const service = await startOwnedLocalService(options);
    const close = service.close;
    let closing;
    service.close = () => closing ??= (async () => {
      // Do not admit a replacement if closing the database failed.
      await close();
      try { await cleanup?.(); } finally { release(); }
    })();
    return service;
  } catch (error) {
    try { await cleanup?.(); } finally { release(); }
    throw error;
  }
}
