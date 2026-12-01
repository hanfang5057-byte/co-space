import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rm, access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

if (process.platform !== 'darwin') throw new Error('This smoke test currently supports macOS bundles only');
const app = path.resolve('apps/desktop/src-tauri/target/release/bundle/macos/CoSpace.app/Contents');
const runtime = path.join(app, 'Resources/desktop/runtime');
const metadata = JSON.parse(await readFile(path.join(runtime, 'package.json'), 'utf8'));
assert.equal(metadata.backend, 'rust', 'the packaged Desktop runtime must use Rust');
await assert.rejects(access(path.join(app, 'MacOS/cospace-node')));
const root = await mkdtemp(path.join(tmpdir(), 'cospace-rust-app-'));
const data = path.join(root, 'data');
await mkdir(data);
const profiles = path.join(root, 'Library/Application Support/CoSpace/local-server/profiles');
const client = new Client({ name: 'native-desktop-smoke', version: '1.0' });
let endpoint, secrets;
try {
  await client.connect(new StdioClientTransport({
    command: path.join(app, 'MacOS/cospace-desktop'),
    args: ['--mcp'],
    env: { HOME: root, PATH: '/usr/bin:/bin', COSPACE_DESKTOP_HOME: data },
    stderr: 'pipe',
  }));
  const names = (await client.listTools()).tools.map(tool => tool.name);
  assert.equal(names.length, 10);
  const created = await client.callTool({ name: 'space_document_create', arguments: { text: '# Native smoke', operationId: 'smoke-create' } });
  assert.equal(created.isError, undefined);
  const reference = JSON.parse(created.content[0].text).reference;
  const read = await client.callTool({ name: 'space_document_read', arguments: { id: reference } });
  assert.equal(JSON.parse(read.content[0].text).content, '# Native smoke');
  const entries = await readdir(profiles);
  assert.equal(entries.length, 1);
  const profile = path.join(profiles, entries[0]);
  endpoint = JSON.parse(await readFile(path.join(profile, 'endpoint.json'), 'utf8'));
  secrets = JSON.parse(await readFile(path.join(profile, 'secrets.json'), 'utf8'));
  const health = await (await fetch(`http://${endpoint.host}:${endpoint.port}/__cospace/health`)).json();
  assert.equal(health.implementation, 'rust');
  console.log('Packaged Rust daemon and MCP created and read a document without a bundled Node runtime.');
} finally {
  await client.close().catch(() => {});
  const entries = await readdir(profiles).catch(() => []);
  const profile = entries.length === 1 ? path.join(profiles, entries[0]) : null;
  if (profile && !endpoint) {
    endpoint = await readFile(path.join(profile, 'endpoint.json'), 'utf8').then(JSON.parse).catch(() => null);
    secrets = await readFile(path.join(profile, 'secrets.json'), 'utf8').then(JSON.parse).catch(() => null);
  }
  if (endpoint && secrets) {
    const response = await fetch(`http://${endpoint.host}:${endpoint.port}/__cospace/control/stop`, {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': secrets.rpcToken }, body: '{}',
    }).catch(() => null);
    if (!response?.ok) process.kill(endpoint.pid, 'SIGTERM');
    for (let i = 0; i < 100; i++) {
      if (!await access(path.join(profile, 'endpoint.json')).then(() => true, () => false)) break;
      await delay(20);
    }
  }
  await rm(root, { recursive: true, force: true });
}
