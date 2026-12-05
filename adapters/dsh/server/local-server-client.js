import path from 'node:path';
import { access } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';
import { safeErrorCode } from '../../../packages/diagnostics/src/index.js';
import { ensureLocalDaemon, probeLocalService, releaseLocalDaemon, restartLocalService, upgradeLocalService } from '../../../packages/local-runtime/src/manager.js';
import { LOCAL_PROTOCOL_VERSION, LOCAL_PROTOCOL_VERSION_HEADER, resolveDataHome, resolveDevelopmentDataHome, resolveRuntimeHome } from '../../../packages/local-runtime/src/paths.js';

const runtimeSource = path.join(path.dirname(fileURLToPath(import.meta.url)), 'runtime');
const workspaceDebugBuild = typeof __COSPACE_DSH_WORKSPACE_DEBUG__ !== 'undefined' && __COSPACE_DSH_WORKSPACE_DEBUG__ === true;
// The build inlines the shared runtime version, so a released plugin can never
// drift from the Local Server package it ships a daemon for. Reading the
// workspace manifest is only the unbundled source/test fallback.
const inlinedRuntimeVersion = typeof __COSPACE_RUNTIME_VERSION__ === 'undefined' ? null : __COSPACE_RUNTIME_VERSION__;
function sourceRuntimeVersion() {
  try { return JSON.parse(readFileSync(new URL('../../../apps/local-server/package.json', import.meta.url), 'utf8')).version; }
  catch { return null; }
}
export function resolveDshDataHome({ env = process.env, workspaceDebug = workspaceDebugBuild } = {}) {
  return workspaceDebug ? resolveDevelopmentDataHome(env) : resolveDataHome(env);
}
export function resolveDshRuntimeVersion(workspaceDebug = workspaceDebugBuild) {
  const runtimeVersion = inlinedRuntimeVersion ?? sourceRuntimeVersion();
  if (!runtimeVersion) throw Object.assign(new Error('The CoSpace runtime version is missing from the DSH plugin package.'), { code: 'LOCAL_SERVER_RUNTIME_MISSING' });
  // A debug DSH build joins the daemon selected by the shared debug profile and
  // is labelled with the same `-dev` suffix the review UI shows.
  return workspaceDebug ? `${runtimeVersion}-dev` : runtimeVersion;
}
async function callWith(endpoint, invalidate, method, args = {}, retry = true) {
  const target = await endpoint();
  let response;
  try { response = await fetch(`${target.url.replace(/\/$/, '')}/__cospace/mcp/rpc`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': target.rpcToken, 'x-cospace-request-id': randomUUID(), [LOCAL_PROTOCOL_VERSION_HEADER]: String(LOCAL_PROTOCOL_VERSION) },
    body: JSON.stringify({ method, args }),
    signal: AbortSignal.timeout(15000),
  }); } catch (error) {
    if (retry) { invalidate(target); return callWith(endpoint, invalidate, method, args, false); }
    throw Object.assign(new Error('CoSpace local service is unavailable'), { code: 'LOCAL_SERVER_UNAVAILABLE', cause: error });
  }
  const body = await response.json();
  if (!response.ok || body.error) throw Object.assign(new Error(body.error?.message || 'CoSpace local service is unavailable'), body.error || { code: 'LOCAL_SERVER_REQUEST_FAILED' });
  return body.result;
}

const listMethods = ['createDocument','getTreeSnapshot','createFolder','moveNode','deleteFolder','renameFolder','readDocument','propose','proposeWithComment','proposeBatch','listSuggestions','listComments','readInstructions','saveInstructions','listSpaces','listDocuments','getDocumentSummaries','readCollaboration','deleteDocument','decide','decideBatch','updateContent','createComment','deleteComment','completeCommentProcessing','linkCommentSuggestion','findSend','prepareSend','finishSend','getDocumentRevision','getChangesAfter'];
const startFailureMessages = {
  LOCAL_SERVER_PROTOCOL_MISMATCH: 'CoSpace is blocked because the Local Server protocol is incompatible. Update or restart CoSpace with a compatible package, then reconnect the Agent.',
  DATA_LAYOUT_MISMATCH: 'CoSpace is blocked because the data layout is newer than this plugin supports. Update the plugin before reconnecting; do not alter the data directory.',
  DATA_LAYOUT_MIGRATION_REQUIRED: 'CoSpace is blocked until its data layout is upgraded. Close other CoSpace sessions, run the Local Server service upgrade, then reconnect the Agent.',
};

export function createDshRemoteServices({ dataHome = resolveDshDataHome(), runtimeHome = resolveRuntimeHome({ dataHome }), sourceVersionHome = runtimeSource, version = resolveDshRuntimeVersion(), ensure = ensureLocalDaemon, diagnostics = () => {} } = {}) {
  let endpointTask;
  let currentTarget;
  const endpoint = () => {
    if (!endpointTask) {
      const task=(async()=>{
        if (ensure === ensureLocalDaemon) {
          try { await Promise.all(['daemon.cjs','package.json','web/index.html','web/app.js','web/app.css'].map(file=>access(path.join(sourceVersionHome,file)))); }
          catch { throw Object.assign(new Error('CoSpace runtime files are missing from the DSH plugin package.'),{code:'LOCAL_SERVER_RUNTIME_MISSING'}); }
        }
        // A debug build tolerates sharing the development profile with any build
        // the watcher produced; a release build must match version and build id.
        const target=await ensure({ dataHome, runtimeHome, sourceVersionHome, version, allowVersionSkew: workspaceDebugBuild, diagnostics });
        currentTarget = {...target,url:target.url||`http://${target.host}:${target.port}/`};
        return currentTarget;
      })();
      endpointTask=task.catch(error=>{endpointTask=null;const code=safeErrorCode(error);throw Object.assign(new Error(startFailureMessages[code]||'CoSpace local service could not be started.'),{code});});
    }
    return endpointTask;
  };
  const invalidate = target => { if (target === currentTarget) { endpointTask = null; currentTarget = null; } };
  const call = (method,args) => callWith(endpoint,invalidate,method,args).catch(error=>{if(error.code==='LOCAL_SERVER_UNAVAILABLE')invalidate(currentTarget);throw error;});
  const space = {}, collaboration = {};
  for (const method of listMethods) space[method] = (...args) => {
    const first = args[0];
    const payload = ['readDocument','listSuggestions','listComments','getDocumentRevision'].includes(method) ? { id: first, ...(args[1] === undefined ? {} : { status: args[1] }) }
      : ['readInstructions','readCollaboration','deleteDocument'].includes(method) ? { docId: first }
        : method === 'findSend' ? { id: first }
          : method === 'decideBatch' ? { decisions: first }
            : first || {};
    if (method === 'getChangesAfter') payload.cursor = first;
    return call(method, payload);
  };
  collaboration.readInstructions = docId => call('readInstructions', { docId });
  collaboration.saveInstructions = args => call('saveInstructions', args);
  // UI sessions opened by this host's forwarded event streams. Restarting the
  // daemon must not be blocked by the very page that asked for the restart, so
  // the host closes its own sessions first; other hosts' sessions still count
  // and still block the replacement.
  const ownedUiSessions = new Set();
  const forwardEvents = async (req,res) => {
    let target=await endpoint(); const sessionId=randomUUID();
    let base;
    for (let attempt=0; attempt<2; attempt++) {
      base=target.url.replace(/\/$/,'');
      try {
        const session=await fetch(`${base}/__cospace/ui/session`,{method:'POST',headers:{'content-type':'application/json','x-cospace-token':target.uiToken},body:JSON.stringify({id:sessionId,action:'open'}),signal:AbortSignal.timeout(3000)});
        if (!session.ok) throw new Error('Event session rejected');
        break;
      } catch {
        invalidate(target);
        if (attempt === 1) throw Object.assign(new Error('CoSpace event session is unavailable'),{code:'LOCAL_SERVER_UNAVAILABLE'});
        target=await endpoint();
      }
    }
    ownedUiSessions.add(sessionId);
    const incoming=new URL(req.url||'/cospace-events','http://localhost');
    const upstreamUrl=new URL(`${base}/cospace-events`); for(const [key,val] of incoming.searchParams)if(key!=='sessionId')upstreamUrl.searchParams.set(key,val);
    upstreamUrl.searchParams.set('sessionId',sessionId);
    const controller=new AbortController(); const close=()=>controller.abort(); res.once('close',close);
    const heartbeat=setInterval(()=>{void fetch(`${base}/__cospace/ui/session`,{method:'POST',headers:{'content-type':'application/json','x-cospace-token':target.uiToken},body:JSON.stringify({id:sessionId,action:'heartbeat'})}).catch(()=>{});},20_000);
    try { const upstream=await fetch(upstreamUrl,{headers:{'x-cospace-token':target.uiToken},signal:controller.signal}); if(!upstream.ok||!upstream.body) throw Object.assign(new Error('CoSpace event stream is unavailable'),{code:'LOCAL_SERVER_UNAVAILABLE'}); res.writeHead(upstream.status,Object.fromEntries(upstream.headers)); for await(const chunk of upstream.body) if(!res.write(chunk)) await new Promise(resolve=>res.once('drain',resolve)); }
    finally {clearInterval(heartbeat);res.off('close',close);controller.abort();ownedUiSessions.delete(sessionId);void fetch(`${base}/__cospace/ui/session`,{method:'POST',headers:{'content-type':'application/json','x-cospace-token':target.uiToken},body:JSON.stringify({id:sessionId,action:'close'})}).catch(()=>{});}
  };
  const closeOwnedUiSessions = async () => {
    if (!ownedUiSessions.size) return;
    const target = currentTarget;
    const ids = [...ownedUiSessions];
    ownedUiSessions.clear();
    if (!target) return;
    const base = target.url.replace(/\/$/, '');
    await Promise.all(ids.map(id => fetch(`${base}/__cospace/ui/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-cospace-token': target.uiToken },
      body: JSON.stringify({ id, action: 'close' }),
      signal: AbortSignal.timeout(1500),
    }).catch(() => {})));
  };
  // Tool-facing service state: the review page can show a drift before the
  // first document request fails, and restart the shared daemon once no other
  // client (including other hosts) is attached.
  const service = {
    status: () => probeLocalService({ dataHome, runtimeHome, version, sourceVersionHome }),
    restart: async () => {
      await closeOwnedUiSessions();
      return restartLocalService({ dataHome, runtimeHome, version, sourceVersionHome });
    },
    // An explicit data-layout upgrade: the same routine the CLI runs, so both
    // entries cannot disagree about backups or ordering.
    upgrade: async () => {
      await closeOwnedUiSessions();
      return upgradeLocalService({ dataHome, runtimeHome, version, sourceVersionHome });
    },
  };
  // Releasing on disposal shortens an otherwise idle daemon's tail from the
  // full idle timeout to a short grace. The daemon refuses while any client is
  // attached, so unloading this plugin never interrupts another host.
  const close = () => releaseLocalDaemon({ dataHome, runtimeHome }).catch(() => ({ released: false }));
  return { space, collaboration, forwardEvents, service, close };
}
