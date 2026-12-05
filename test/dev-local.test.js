import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { stopLocalDaemon } from '../packages/local-runtime/src/manager.js';
import { LOCAL_PROTOCOL_VERSION, LOCAL_PROTOCOL_VERSION_HEADER, resolveRuntimeHome } from '../packages/local-runtime/src/paths.js';

const root = path.resolve(import.meta.dirname, '..');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate, message, child, output, failure) {
  for (let i = 0; i < 150; i++) {
    if (await predicate()) return;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Process exited while waiting for ${message}: ${output()}`);
    const reason = await failure?.();
    if (reason) throw new Error(`Failed while waiting for ${message}: ${reason}\n${output()}`);
    await delay(100);
  }
  throw new Error(`Timed out: ${message}: ${output()}`);
}

test('development service rebuilds, waits for MCP clients, and stops cleanly', { timeout: 45000 }, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cospace-dev-test-'));
  const runtimeHome = resolveRuntimeHome({ dataHome: home });
  const marker = path.join(root, 'assets', `.dev-test-${process.pid}.js`);
  const child = spawn(process.execPath, ['scripts/dev-local.mjs'], { cwd: root, env: { ...process.env, COSPACE_DEV_HOME: home, COSPACE_DEV_NO_OPEN: '1' }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  let startupFailed = false;
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { output += chunk; });
  try {
    await waitFor(() => /\[dev:local\] http:\/\/127\.0\.0\.1:\d+\//.test(output), 'initial startup', child, () => output, async () => {
      const log = await readFile(path.join(runtimeHome, 'daemon.log'), 'utf8').catch(() => '');
      const reason = log.match(/(?:Error: )?listen (?:EPERM|EACCES)[^\n]*/)?.[0];
      startupFailed = Boolean(reason);
      return reason;
    });
    const endpoint = JSON.parse(await readFile(path.join(runtimeHome, 'endpoint.json'), 'utf8'));
    const secrets = JSON.parse(await readFile(path.join(runtimeHome, 'secrets.json'), 'utf8'));
    const url = `http://127.0.0.1:${endpoint.port}`;
    const health = await (await fetch(`${url}/__cospace/health`)).json();
    assert.equal(health.implementation, 'node');
    const client = new Client({ name: 'dev-test', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'scripts/dev-local.mjs'), 'mcp'], env: { ...process.env, COSPACE_DEV_HOME: home } }));
    const created = await client.callTool({ name: 'space_document_create', arguments: { text: '# Development', operationId: 'dev-create' } });
    assert.notEqual(created.isError, true);
    const document = JSON.parse(created.content[0].text);
    assert.match(document.reviewUrl, /^http:\/\/127\.0\.0\.1:\d+\//);
    await client.close();
    const session = randomUUID();
    const uiSession = randomUUID();
    assert.equal((await fetch(`${url}/__cospace/ui/session`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-cospace-token': secrets.uiToken }, body: JSON.stringify({ action: 'open', id: uiSession }) })).status, 200);
    const send = action => fetch(`${url}/__cospace/mcp/session`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-cospace-rpc-token': secrets.rpcToken, [LOCAL_PROTOCOL_VERSION_HEADER]: String(LOCAL_PROTOCOL_VERSION) }, body: JSON.stringify({ action, id: session }) });
    assert.equal((await send('open')).status, 200);
    await writeFile(marker, '// development watcher test\n');
    await waitFor(() => output.includes('Restart deferred:'), 'restart deferred', child, () => output);
    assert.equal((await (await fetch(`${url}/__cospace/health`)).json()).version, endpoint.version);
    assert.match(endpoint.buildId ?? '', /^[0-9a-f]{12}$/);
    assert.equal((await send('close')).status, 200);
    // A rebuild keeps the released `-dev` version, and an unchanged source tree
    // keeps its content-addressed build id; the restarted daemon is therefore
    // identified by its process id, not by a fabricated timestamp version.
    await waitFor(async () => {
      try { return JSON.parse(await readFile(path.join(runtimeHome, 'endpoint.json'), 'utf8')).pid !== endpoint.pid; } catch { return false; }
    }, 'rebuild after disconnect', child, () => output);
    const updated = JSON.parse(await readFile(path.join(runtimeHome, 'endpoint.json'), 'utf8'));
    assert.equal(updated.port, endpoint.port);
    assert.equal(updated.version, endpoint.version);
    assert.equal(updated.buildId, endpoint.buildId);
    assert.equal((await fetch(`${url}/`)).status, 200);
    const reopened = new Client({ name: 'dev-test', version: '1.0.0' });
    await reopened.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'scripts/dev-local.mjs'), 'mcp'], env: { ...process.env, COSPACE_DEV_HOME: home } }));
    const read = await reopened.callTool({ name: 'space_document_read', arguments: { id: document.reference } });
    assert.equal(JSON.parse(read.content[0].text).content, '# Development');
    await reopened.close();
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill(startupFailed ? 'SIGKILL' : 'SIGTERM');
      let timeout;
      await Promise.race([exited, new Promise(resolve => { timeout = setTimeout(resolve, 8000); })]);
      clearTimeout(timeout);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    await stopLocalDaemon({ dataHome: home, runtimeHome, allowActiveUiSessions: true }).catch(() => {});
    await rm(marker, { force: true });
    await rm(home, { recursive: true, force: true });
  }
  if (process.platform !== 'win32') assert.match(output, /stopped; data preserved/);
});


test('development cleanup preserves documents, permits a shared debug profile, and rejects production data', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cospace-dev-clean-'));
  const runtimeHome = resolveRuntimeHome({ dataHome: home });
  const sentinel = path.join(home, 'document-sentinel');
  try {
    await writeFile(sentinel, 'preserve');
    await mkdir(path.join(runtimeHome, 'versions', 'old'), { recursive: true });
    await writeFile(path.join(runtimeHome, 'versions', 'old', 'runtime.json'), '{}');
    const invoke = env => spawnSync(process.execPath, ['scripts/dev-local.mjs', 'clean'], { cwd: root, encoding: 'utf8', env: { ...process.env, ...env } });
    const shared = invoke({ COSPACE_DEV_HOME: home, COSPACE_WEB_HOME: home });
    assert.equal(shared.status, 0, shared.stderr);
    assert.equal(await readFile(sentinel, 'utf8'), 'preserve');
    const production = path.join(os.homedir(), '.cospace', 'webapp');
    const rejected = invoke({ COSPACE_DEV_HOME: production, COSPACE_WEB_HOME: production });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /must differ from production Local Server and DSH data directories/);
    assert.equal(await readFile(sentinel, 'utf8'), 'preserve');
    const cleaned = invoke({ COSPACE_DEV_HOME: home, COSPACE_WEB_HOME: path.join(home, 'other-profile') });
    assert.equal(cleaned.status, 0, cleaned.stderr);
    assert.equal(await readFile(sentinel, 'utf8'), 'preserve');
    await assert.rejects(readFile(path.join(runtimeHome, 'versions', 'old', 'runtime.json')), error => error.code === 'ENOENT');
  } finally { await rm(home, { recursive: true, force: true }); }
});
