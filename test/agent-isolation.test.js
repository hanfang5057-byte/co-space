import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { startLocalService } from '../packages/local-runtime/src/service.js';
import { LOCAL_PROTOCOL_VERSION, LOCAL_PROTOCOL_VERSION_HEADER, resolveDataHome, resolveRuntimeHome } from '../packages/local-runtime/src/paths.js';

test('agent daemons use independent documents, credentials and lifetimes', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cospace-agent-isolation-'));
  const services = [];
  try {
    for (const agent of ['workbuddy', 'dsh']) {
      const env = { HOME: root, XDG_DATA_HOME: path.join(root, 'runtime'), COSPACE_AGENT: agent };
      const dataHome = resolveDataHome(env);
      services.push(await startLocalService({ dataHome, runtimeHome: resolveRuntimeHome({ dataHome, env }), versionHome: path.resolve('apps/local-server/dist') }));
    }
    const [first, second] = services;
    assert.notEqual(first.port, second.port);
    assert.notEqual(first.rpcToken, second.rpcToken);
    const call = async (service, method, args, token = service.rpcToken) => {
      const response = await fetch(`${service.url}__cospace/mcp/rpc`, {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': token, [LOCAL_PROTOCOL_VERSION_HEADER]: String(LOCAL_PROTOCOL_VERSION) },
        body: JSON.stringify({ method, args }),
      });
      return { response, body: await response.json() };
    };
    const created = await call(first, 'createDocument', { content: '# Agent one', operationId: 'agent-isolation-create' });
    assert.equal(created.response.status, 200);
    assert.equal((await call(second, 'readDocument', { id: created.body.result.id })).response.status, 400);
    assert.equal((await call(second, 'readDocument', { id: created.body.result.id }, first.rpcToken)).response.status, 403);
    await first.close();
    assert.equal((await fetch(`${second.url}__cospace/health`)).status, 200);
  } finally {
    await Promise.all(services.map(service => service.close().catch(() => {})));
    await rm(root, { recursive: true, force: true });
  }
});
