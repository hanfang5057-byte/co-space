import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createDshRemoteServices, resolveDshDataHome, resolveDshRuntimeVersion } from '../adapters/dsh/server/local-server-client.js';
import { startLocalService } from '../packages/local-runtime/src/service.js';
import { localServiceStatus, stopLocalDaemon } from '../packages/local-runtime/src/manager.js';
import { LOCAL_PROTOCOL_VERSION, LOCAL_PROTOCOL_VERSION_HEADER, resolveDevelopmentDataHome, resolveRuntimeHome } from '../packages/local-runtime/src/paths.js';

const runtimeVersion = JSON.parse(readFileSync(new URL('../apps/local-server/package.json', import.meta.url), 'utf8')).version;

test('workspace-linked DSH and Local Server debug scripts resolve the same data and runtime profiles', () => {
  const root=mkdtempSync(path.join(tmpdir(),'cospace-debug-profile-'));
  try {
    const dataHome=resolveDshDataHome({workspaceDebug:true,env:{}});
    assert.equal(dataHome,resolveDevelopmentDataHome({}));
    assert.equal(resolveDshDataHome({workspaceDebug:true,env:{COSPACE_DEV_HOME:path.join(root,'custom')}}),path.join(root,'custom'));
    assert.equal(resolveDshDataHome({workspaceDebug:true,env:{COSPACE_WEB_HOME:path.join(root,'production-override')}}),resolveDevelopmentDataHome({}));
    assert.notEqual(resolveDshDataHome({workspaceDebug:false,env:{}}),resolveDevelopmentDataHome({}));
    // A debug build keeps the released version and only adds the `-dev` label,
    // so a stale plugin can never be mistaken for another release line.
    assert.equal(resolveDshRuntimeVersion(true), `${runtimeVersion}-dev`);
    assert.equal(resolveDshRuntimeVersion(false), runtimeVersion);
    assert.equal(resolveRuntimeHome({dataHome}),resolveRuntimeHome({dataHome:resolveDevelopmentDataHome({})}));
  } finally { rmSync(root,{recursive:true,force:true}); }
});

test('DSH remote services share daemon writes and receive daemon SSE changes', async () => {
  const root=mkdtempSync(path.join(tmpdir(),'cospace-dsh-shared-'));
  let daemon;
  try {
    daemon=await startLocalService({dataHome:path.join(root,'data'),runtimeHome:path.join(root,'run'),versionHome:root,daemonIdleTimeoutMs:0});
    const services=createDshRemoteServices({dataHome:path.join(root,'data'),runtimeHome:path.join(root,'run'),sourceVersionHome:root,ensure:async()=>daemon});
    const response=new EventEmitter();let payload='',resolveChanged;response.writeHead=()=>{};response.write=chunk=>{payload+=Buffer.from(chunk).toString();resolveChanged?.();return true;};response.end=()=>{};
    const changed=new Promise((resolve,reject)=>{const timeout=setTimeout(()=>reject(new Error('SSE change did not arrive')),3000);resolveChanged=()=>{if(payload.includes('event: document.changed')){clearTimeout(timeout);resolve();}};});
    const forwarding=services.forwardEvents({url:'/cospace-events?after=0',method:'GET'},response);
    const folder=await services.space.createFolder({id:'caller-folder-id',name:'Shared folder',baseTreeRevision:0,operationId:'shared-folder-create'});
    assert.match(folder.id,/^folder-[0-9a-f-]{36}$/);
    assert.equal((await services.space.createFolder({id:'another-caller-id',name:'Shared folder',baseTreeRevision:0,operationId:'shared-folder-create'})).id,folder.id);
    const titled=await services.space.createDocument({title:'Daemon formats titles',operationId:'shared-title-create'});
    assert.equal(titled.content,'# Daemon formats titles\n\n\n');
    const created=await services.space.createDocument({id:'shared-doc',content:'# Shared',operationId:'shared-op'});
    assert.match(created.id,/^doc-[0-9a-f-]{36}$/);
    assert.equal((await services.space.readDocument(created.id)).content,'# Shared');
    await changed;
    response.emit('close');await forwarding.catch(()=>{});
    services.close();
  } finally { await daemon?.close(); rmSync(root,{recursive:true,force:true}); }
});

test('DSH and Local Server reuse one daemon when their debug profiles match', async () => {
  const root=mkdtempSync(path.join(tmpdir(),'cospace-dual-host-'));
  const dataHome=path.join(root,'data');
  const runtimeHome=resolveRuntimeHome({dataHome,env:{HOME:root},platform:process.platform});
  let daemon;
  try {
    daemon=await startLocalService({dataHome,runtimeHome,versionHome:root,daemonIdleTimeoutMs:60_000});
    const services=createDshRemoteServices({dataHome,runtimeHome,sourceVersionHome:root,ensure:async()=>daemon});
    const created=await services.space.createDocument({id:'one-daemon-doc',content:'# Shared profile',operationId:'shared-profile-create'});
    const docs=await services.space.listDocuments();
    const status=await localServiceStatus({dataHome,runtimeHome});
    assert.match(created.id,/^doc-[0-9a-f-]{36}$/);
    assert.equal(docs.some(doc=>doc.id===created.id),true);
    assert.equal(status.pid,daemon.pid);
    assert.equal(status.runtimeId,daemon.runtimeId);
    assert.equal(status.activeUiSessions,0);
  } finally { await daemon?.close(); rmSync(root,{recursive:true,force:true}); }
});

test('a rejected daemon startup is not cached and a later DSH request retries startup', async () => {
  let attempts=0;
  const services=createDshRemoteServices({dataHome:'/tmp/dsh-retry-data',runtimeHome:'/tmp/dsh-retry-runtime',sourceVersionHome:'/tmp/dsh-retry-assets',ensure:async()=>{attempts++;if(attempts===1)throw new Error('start failed');return {host:'127.0.0.1',port:1,rpcToken:'invalid',uiToken:'invalid'};}});
  await assert.rejects(services.space.listDocuments());
  await assert.rejects(services.space.listDocuments());
  assert.equal(attempts,3); // The second request refreshes its unreachable endpoint once.
});

test('DSH Agent calls receive local protocol guidance without making an RPC request', async () => {
  let starts = 0;
  const services = createDshRemoteServices({
    dataHome: '/tmp/dsh-protocol-data',
    runtimeHome: '/tmp/dsh-protocol-runtime',
    sourceVersionHome: '/tmp/dsh-protocol-assets',
    ensure: async () => {
      starts++;
      throw Object.assign(new Error('internal protocol details'), { code: 'LOCAL_SERVER_PROTOCOL_MISMATCH' });
    },
  });
  await assert.rejects(services.space.listDocuments(), error => {
    assert.equal(error.code, 'LOCAL_SERVER_PROTOCOL_MISMATCH');
    assert.match(error.message, /protocol is incompatible/);
    assert.match(error.message, /reconnect the Agent/);
    assert.doesNotMatch(error.message, /internal protocol details/);
    return true;
  });
  assert.equal(starts, 1);
});

test('the DSH client forwards host diagnostics and the debug skew policy to daemon startup', async () => {
  const calls=[];
  const diagnostics=()=>{};
  const services=createDshRemoteServices({dataHome:'/tmp/dsh-options-data',runtimeHome:'/tmp/dsh-options-runtime',sourceVersionHome:'/tmp/dsh-options-assets',diagnostics,ensure:async options=>{calls.push(options);return {host:'127.0.0.1',port:1,rpcToken:'invalid',uiToken:'invalid'};}});
  await assert.rejects(services.space.listDocuments());
  assert.equal(calls.length,2); // The unreachable endpoint is refreshed once.
  assert.equal(calls[0].version,runtimeVersion);
  assert.equal(calls[0].diagnostics,diagnostics,'daemon start, reuse and skew must reach the host logger');
  // A released build is strict; only a workspace debug build tolerates skew.
  assert.equal(calls[0].allowVersionSkew,false);
});

test('actual DSH client and Local Server simultaneously cold-start one shared daemon', { timeout: 60000 }, async () => {
  const { ensureLocalDaemon, stopLocalDaemon } = await import('../packages/local-runtime/src/manager.js');
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-dual-cold-start-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = path.join(root, 'runtime');
  const sourceVersionHome = path.resolve('apps/local-server/dist');
  const services = createDshRemoteServices({ dataHome, runtimeHome, sourceVersionHome, version: runtimeVersion });
  try {
    const [docs, daemon] = await Promise.all([
      services.space.listDocuments(),
      ensureLocalDaemon({ dataHome, runtimeHome, sourceVersionHome, version: runtimeVersion }),
    ]);
    assert.ok(Array.isArray(docs));
    assert.equal((await localServiceStatus({ dataHome, runtimeHome })).pid, daemon.pid);
    const doc = await services.space.createDocument({ id: 'dual-start-test', content: '# Shared', operationId: 'dual-start-test' });
    assert.match(doc.id, /^doc-[0-9a-f-]{36}$/);
    const headers = { 'content-type': 'application/json', 'x-cospace-rpc-token': daemon.rpcToken, [LOCAL_PROTOCOL_VERSION_HEADER]: String(LOCAL_PROTOCOL_VERSION) };
    const response = await fetch(`http://${daemon.host}:${daemon.port}/__cospace/mcp/rpc`, { method: 'POST', headers, body: JSON.stringify({ method: 'readDocument', args: { id: doc.id } }) });
    assert.equal((await response.json()).result.content, '# Shared');
  } finally {
    services.close();
    await stopLocalDaemon({ dataHome, runtimeHome, allowActiveUiSessions: true }).catch(() => {});
    rmSync(root, { recursive: true, force: true });
  }
});

test('DSH reconnects within the same request when its cached daemon endpoint is stale', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-dsh-reconnect-'));
  let daemon;
  try {
    daemon = await startLocalService({ dataHome: path.join(root, 'data'), runtimeHome: path.join(root, 'run'), versionHome: root, daemonIdleTimeoutMs: 0 });
    let attempts = 0;
    const services = createDshRemoteServices({ dataHome: path.join(root, 'data'), runtimeHome: path.join(root, 'run'), sourceVersionHome: root, ensure: async () => ++attempts === 1 ? { host: '127.0.0.1', port: 1, rpcToken: 'invalid' } : daemon });
    const result = await services.space.listDocuments();
    assert.ok(Array.isArray(result));
    assert.equal(attempts, 2);
    services.close();
  } finally { await daemon?.close(); rmSync(root, { recursive: true, force: true }); }
});

test('DSH event stream refreshes a stale cached endpoint on reconnect', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-dsh-sse-reconnect-'));
  let daemon;
  try {
    daemon = await startLocalService({ dataHome: path.join(root, 'data'), runtimeHome: path.join(root, 'run'), versionHome: root, daemonIdleTimeoutMs: 0 });
    let attempts = 0;
    const services = createDshRemoteServices({ dataHome: path.join(root, 'data'), runtimeHome: path.join(root, 'run'), sourceVersionHome: root, ensure: async () => ++attempts === 1 ? {host:'127.0.0.1',port:1,uiToken:'invalid'} : daemon });
    const response = new EventEmitter();
    let opened;
    const connected = new Promise(resolve => { opened = resolve; });
    response.writeHead = () => opened(); response.write = () => true; response.end = () => {};
    const forwarding = services.forwardEvents({url:'/cospace-events?after=0'}, response);
    await Promise.race([connected, forwarding.then(() => { throw new Error('stream closed before connecting'); })]);
    assert.equal(attempts, 2);
    response.emit('close'); await forwarding.catch(() => {}); services.close();
  } finally { await daemon?.close(); rmSync(root, {recursive:true,force:true}); }
});

test('DSH remote services report daemon drift without stopping the shared daemon on close', async () => {
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-dsh-release-'));
  const dataHome = path.join(root, 'data');
  const runtimeHome = path.join(root, 'run');
  let daemon;
  try {
    daemon = await startLocalService({ dataHome, runtimeHome, versionHome: root, daemonIdleTimeoutMs: 0, releaseGraceMs: 100 });
    const services = createDshRemoteServices({ dataHome, runtimeHome, sourceVersionHome: root, ensure: async () => daemon });
    const status = await services.service.status();
    assert.equal(status.running, true);
    // The test daemon reports the default 0.0.0 build, so the adapter's shipped
    // runtime version differs: the preflight must surface that drift.
    assert.equal(status.upgradeRequired, true);
    assert.equal(status.relation, 'host-ahead');
    await services.close();
    assert.equal((await fetch(`${daemon.url}__cospace/health`)).status, 200);
  } finally { await daemon?.close().catch(() => {}); rmSync(root, { recursive: true, force: true }); }
});

test('DSH page leases remain independent of streams and of other pages', async () => {
  const { createServer } = await import('node:http');
  const { randomUUID } = await import('node:crypto');
  const root = mkdtempSync(path.join(tmpdir(), 'cospace-dsh-page-session-'));
  const dataHome = path.join(root, 'data'), runtimeHome = path.join(root, 'run');
  let daemon, server, services;
  try {
    daemon = await startLocalService({ dataHome, runtimeHome, versionHome: root, daemonIdleTimeoutMs: 0 });
    services = createDshRemoteServices({ dataHome, runtimeHome, sourceVersionHome: path.resolve('apps/local-server/dist'), version: runtimeVersion, ensure: async () => daemon });
    server = createServer((req, res) => req.url.startsWith('/cospace-events') ? services.forwardEvents(req, res).catch(() => res.destroy()) : services.forwardPageSession(req, res));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const send = (id, action, secret) => fetch(`http://127.0.0.1:${server.address().port}/cospace-session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, action, secret }) });
    const health = async () => (await (await fetch(`${daemon.url}__cospace/health`)).json()).activeUiSessions;
    const first = randomUUID(), second = randomUUID(), firstSecret = randomUUID() + randomUUID(), secondSecret = randomUUID() + randomUUID();
    assert.equal((await send(first, 'open', firstSecret)).status, 200);
    assert.equal((await send(second, 'open', secondSecret)).status, 200);
    assert.equal(await health(), 2);
    const stream = await fetch(`http://127.0.0.1:${server.address().port}/cospace-events?sessionId=${first}`);
    assert.equal(stream.status, 200);
    assert.equal(await health(), 3);
    assert.equal((await send(second, 'close', firstSecret)).status, 503);
    assert.equal(await health(), 3);
    assert.equal((await send(first, 'close', firstSecret)).status, 200);
    assert.equal(await health(), 1);
    await stream.body.cancel().catch(() => {});
    const refused = await services.service.restart(randomUUID());
    assert.equal(refused.restarted, false, 'another page must block a restart');
    assert.equal((await send(second, 'close', secondSecret)).status, 200);
    const restarted = await services.service.restart(randomUUID());
    assert.equal(restarted.restarted, true);
    await services.close();
  } finally { if (server) await new Promise(resolve => server.close(resolve)); await services?.close().catch(() => {}); await daemon?.close().catch(() => {}); await stopLocalDaemon({ dataHome, runtimeHome }).catch(() => {}); rmSync(root, { recursive: true, force: true }); }
});

test('DSH does not replay an uncertain write after the daemon drops its response', async () => {
  const { createServer } = await import('node:http');
  let calls = 0, discoveries = 0;
  const server = createServer((_req, res) => { calls++; res.destroy(); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const services = createDshRemoteServices({ dataHome: '/tmp/cospace-write-retry-test', runtimeHome: '/tmp/cospace-write-retry-runtime', ensure: async () => { discoveries++; return { host: '127.0.0.1', port: server.address().port, rpcToken: 'test' }; } });
  try {
    await assert.rejects(services.space.createDocument({ content: '# Test', operationId: 'uncertain-write' }), error => error.code === 'LOCAL_SERVER_UNAVAILABLE' && /result is unknown/.test(error.message));
    assert.equal(calls, 1);
    assert.equal(discoveries, 1);
  } finally { await services.close(); await new Promise(resolve => server.close(resolve)); }
});
