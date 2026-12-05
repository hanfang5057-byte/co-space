import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createServer } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { startLocalService } from '../packages/local-runtime/src/service.js';
import { startStdioMcp } from '../packages/local-runtime/src/mcp-client.js';
import { ensureLocalDaemon, stopLocalDaemon } from '../packages/local-runtime/src/manager.js';
import { LOCAL_PROTOCOL_VERSION, LOCAL_PROTOCOL_VERSION_HEADER } from '../packages/local-runtime/src/paths.js';

const body = result => JSON.parse(result.content[0].text);

test('MCP rediscovers a replacement daemon and returns its current review URL', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-mcp-recovery-'));
  const options = { dataHome: path.join(root, 'data'), runtimeHome: path.join(root, 'run'), versionHome: path.resolve('apps/local-server/dist'), version: '0.2.6-test', port: 0, daemonIdleTimeoutMs: 0 };
  let daemon, mcp;
  const client = new Client({ name: 'recovery-test', version: '1' });
  const [server, transport] = InMemoryTransport.createLinkedPair();
  try {
    daemon = await startLocalService(options);
    const original = daemon.url;
    let recoveries = 0;
    mcp = await startStdioMcp(daemon, { transport: server, recoverEndpoint: async () => { recoveries++; return daemon; } });
    await client.connect(transport);
    const created = body(await client.callTool({ name: 'space_document_create', arguments: { text: '# Recovery', operationId: 'recovery-create-1' } }));
    await daemon.close();
    daemon = await startLocalService(options);
    assert.notEqual(daemon.url, original);
    const results = await Promise.all([1, 2].map(() => client.callTool({ name: 'space_document_read', arguments: { id: created.id } })));
    for (const result of results) { assert.equal(result.isError, undefined); assert.match(body(result).reviewUrl, new RegExp(`^${daemon.url.replaceAll('.', '\\.')}`)); }
    assert.equal(recoveries, 1);
  } finally { await client.close().catch(() => {}); await mcp?.close().catch(() => {}); await daemon?.close().catch(() => {}); await rm(root, { recursive: true, force: true }); }
});

test('MCP replays a committed create with the same operation ID after a lost response', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-mcp-replay-'));
  let daemon, mcp, proxy;
  const client = new Client({ name: 'replay-test', version: '1' });
  const [server, transport] = InMemoryTransport.createLinkedPair();
  try {
    daemon = await startLocalService({ dataHome: path.join(root, 'data'), runtimeHome: path.join(root, 'run'), versionHome: path.resolve('apps/local-server/dist'), port: 0, daemonIdleTimeoutMs: 0 });
    proxy = createServer(async (req, res) => {
      const chunks = []; for await (const chunk of req) chunks.push(chunk);
      const response = await fetch(new URL(req.url, daemon.url), { method: req.method, headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': daemon.rpcToken, 'x-cospace-protocol-version': req.headers['x-cospace-protocol-version'] }, body: Buffer.concat(chunks) });
      const text = await response.text();
      if (req.url === '/__cospace/mcp/rpc') { res.destroy(); return; }
      res.writeHead(response.status, { 'content-type': 'application/json' }); res.end(text);
    });
    await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
    mcp = await startStdioMcp({ url: `http://127.0.0.1:${proxy.address().port}/`, rpcToken: daemon.rpcToken }, { transport: server, recoverEndpoint: async () => daemon });
    await client.connect(transport);
    const result = await client.callTool({ name: 'space_document_create', arguments: { text: '# Once', operationId: 'recovery-create-once' } });
    assert.equal(result.isError, undefined);
    const document = body(result);
    const read = await client.callTool({ name: 'space_document_read', arguments: { id: document.id } });
    assert.equal(body(read).content, '# Once');
    const treeResponse = await fetch(`${daemon.url}__cospace/mcp/rpc`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': daemon.rpcToken, [LOCAL_PROTOCOL_VERSION_HEADER]: String(LOCAL_PROTOCOL_VERSION) }, body: JSON.stringify({ method: 'getTreeSnapshot', args: {} }) });
    const tree = await treeResponse.json();
    assert.equal(tree.result.documents.length, 1, 'the lost response must not create a second document');
    assert.equal(tree.result.documents[0].id, document.id);
    const health = await (await fetch(`${daemon.url}__cospace/health`)).json();
    assert.ok(health.activeMcpClients >= 1);
  } finally { await client.close().catch(() => {}); await mcp?.close().catch(() => {}); if (proxy) await new Promise(resolve => proxy.close(resolve)); await daemon?.close().catch(() => {}); await rm(root, { recursive: true, force: true }); }
});

test('MCP recovers from a killed daemon when its preferred port is occupied', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-mcp-crash-'));
  const options = { dataHome: path.join(root, 'data'), runtimeHome: path.join(root, 'run'), sourceVersionHome: path.resolve('apps/local-server/dist'), version: '0.2.6-test' };
  const client = new Client({ name: 'crash-test', version: '1' });
  const [server, transport] = InMemoryTransport.createLinkedPair();
  let endpoint, mcp, blocker;
  try {
    endpoint = await ensureLocalDaemon(options);
    const url = `http://${endpoint.host}:${endpoint.port}/`;
    mcp = await startStdioMcp({ ...endpoint, url }, { transport: server, recoverEndpoint: () => ensureLocalDaemon(options) });
    await client.connect(transport);
    const created = body(await client.callTool({ name: 'space_document_create', arguments: { text: '# Crash', operationId: 'crash-create-1' } }));
    process.kill(endpoint.pid, 'SIGKILL');
    for (let n = 0; n < 100; n++) { try { process.kill(endpoint.pid, 0); await new Promise(resolve => setTimeout(resolve, 20)); } catch (error) { if (error.code === 'ESRCH') break; throw error; } }
    let leakedToken = false;
    blocker = createServer((req, res) => {
      if (req.headers['x-cospace-rpc-token']) leakedToken = true;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(req.url === '/__cospace/health'
        ? { ready: true, runtimeId: endpoint.runtimeId, instanceId: endpoint.instanceId, protocolVersion: LOCAL_PROTOCOL_VERSION - 1 }
        : { result: {} }));
    });
    await new Promise((resolve, reject) => { blocker.once('error', reject); blocker.listen(endpoint.port, '127.0.0.1', resolve); });
    const result = await client.callTool({ name: 'space_document_read', arguments: { id: created.id } });
    assert.equal(result.isError, undefined);
    assert.equal(body(result).content, '# Crash');
    assert.notEqual(new URL(body(result).reviewUrl).port, String(endpoint.port));
    assert.equal(leakedToken, false, 'a process occupying the old port must not receive the RPC secret');
  } finally {
    await client.close().catch(() => {}); await mcp?.close().catch(() => {});
    if (blocker) await new Promise(resolve => blocker.close(resolve));
    await stopLocalDaemon(options).catch(() => {}); await rm(root, { recursive: true, force: true });
  }
});

test('MCP heartbeat rediscovers a dead daemon without waiting for a tool call', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-heartbeat-recovery-'));
  const options = { dataHome: path.join(root, 'data'), runtimeHome: path.join(root, 'run'), versionHome: path.resolve('apps/local-server/dist'), port: 0, daemonIdleTimeoutMs: 0 };
  const client = new Client({ name: 'heartbeat-recovery-test', version: '1' });
  const [server, transport] = InMemoryTransport.createLinkedPair();
  let daemon, mcp;
  try {
    daemon = await startLocalService(options);
    let replacements = 0;
    mcp = await startStdioMcp(daemon, { transport: server, heartbeatIntervalMs: 50, recoverEndpoint: async () => { replacements++; return daemon; } });
    await client.connect(transport);
    await daemon.close();
    daemon = await startLocalService(options);
    let active = 0;
    for (let n = 0; n < 40 && !active; n++) { await new Promise(resolve => setTimeout(resolve, 25)); active = (await (await fetch(`${daemon.url}__cospace/health`)).json()).activeMcpClients; }
    assert.equal(active, 1);
    assert.equal(replacements, 1);
  } finally { await client.close().catch(() => {}); await mcp?.close().catch(() => {}); await daemon?.close().catch(() => {}); await rm(root, { recursive: true, force: true }); }
});
