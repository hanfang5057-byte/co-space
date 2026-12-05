import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { localServiceStatus, stopLocalDaemon } from '../packages/local-runtime/src/manager.js';
import { resolveRuntimeHome } from '../packages/local-runtime/src/paths.js';

const root = path.resolve(import.meta.dirname, '..');
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate, message, child, output, failure, attempts = 150) {
  for (let i = 0; i < attempts; i++) {
    if (await predicate()) return;
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`Process exited while waiting for ${message}: ${output()}`);
    const reason = await failure?.();
    if (reason) throw new Error(`Failed while waiting for ${message}: ${reason}\n${output()}`);
    await delay(100);
  }
  throw new Error(`Timed out: ${message}: ${output()}`);
}

test('watcher starts, replaces and stops the development daemon while MCP remains host-owned', { timeout: 70000 }, async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cospace-dev-test-'));
  const runtimeHome = resolveRuntimeHome({ dataHome: home });
  const marker = path.join(root, 'assets', `.dev-test-${process.pid}.js`);
  const child = spawn(process.execPath, ['scripts/dev-local.mjs'], { cwd: root, env: { ...process.env, COSPACE_DEV_HOME: home }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '', client;
  child.stdout.on('data', chunk => { output += chunk; }); child.stderr.on('data', chunk => { output += chunk; });
  try {
    await waitFor(() => output.includes('[dev:local] daemon ready:'), 'daemon startup', child, () => output);
    const first = await localServiceStatus({ dataHome: home, runtimeHome });
    assert.equal(first.running, true);
    client = new Client({ name: 'dev-test', version: '1.0.0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(root, 'scripts/dev-local.mjs'), 'mcp'], env: { ...process.env, COSPACE_DEV_HOME: home } }));
    const created = await client.callTool({ name: 'space_document_create', arguments: { text: '# Development', operationId: 'dev-create' } });
    const document = JSON.parse(created.content[0].text);
    process.kill(first.pid, 'SIGKILL');
    await waitFor(async () => !(await localServiceStatus({ dataHome: home, runtimeHome })).running, 'daemon crash', child, () => output);
    const recovered = await client.callTool({ name: 'space_document_read', arguments: { id: document.reference } });
    assert.equal(JSON.parse(recovered.content[0].text).content, '# Development', 'MCP waits for watcher recovery');
    const staged = (output.match(/\[dev:local\] staged /g) || []).length;
    await writeFile(marker, '// development watcher test\n');
    await waitFor(() => (output.match(/\[dev:local\] staged /g) || []).length > staged, 'rebuild', child, () => output);
    const read = await client.callTool({ name: 'space_document_read', arguments: { id: document.reference } });
    assert.equal(JSON.parse(read.content[0].text).content, '# Development');
    const exited = new Promise(resolve => child.once('exit', resolve)); child.kill('SIGTERM'); await exited;
    assert.equal((await localServiceStatus({ dataHome: home, runtimeHome })).running, false);
  } finally {
    await client?.close().catch(() => {});
    if (child.exitCode === null && child.signalCode === null) { child.kill('SIGTERM'); await new Promise(resolve => child.once('exit', resolve)); }
    await stopLocalDaemon({ dataHome: home, runtimeHome, allowActiveUiSessions: true }).catch(() => {});
    await rm(marker, { force: true }); await rm(home, { recursive: true, force: true });
  }
});

test('development cleanup preserves documents and rejects production data', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cospace-dev-clean-'));
  const runtimeHome = resolveRuntimeHome({ dataHome: home });
  const sentinel = path.join(home, 'document-sentinel');
  const stagedBuild = path.join(runtimeHome, 'latest-dev-build.json');
  try {
    await mkdir(runtimeHome, { recursive: true });
    await writeFile(sentinel, 'preserve');
    await writeFile(stagedBuild, '{"schemaVersion":1}');
    await mkdir(path.join(runtimeHome, 'versions', 'old'), { recursive: true });
    await writeFile(path.join(runtimeHome, 'versions', 'old', 'runtime.json'), '{}');
    const invoke = env => spawnSync(process.execPath, ['scripts/dev-local.mjs', 'clean'], { cwd: root, encoding: 'utf8', env: { ...process.env, ...env } });
    const agentProduction = path.join(home, '.cospace', 'agents', 'claude-code');
    const agentRejected = invoke({ HOME: home, COSPACE_AGENT: 'claude-code', COSPACE_DEV_HOME: agentProduction, COSPACE_WEB_HOME: undefined });
    assert.notEqual(agentRejected.status, 0);
    assert.match(agentRejected.stderr, /must differ from production/);
    const shared = invoke({ COSPACE_DEV_HOME: home, COSPACE_WEB_HOME: home });
    assert.notEqual(shared.status, 0, 'the development profile cannot be the configured production profile');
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
    await assert.rejects(readFile(stagedBuild), error => error.code === 'ENOENT');
  } finally { await rm(home, { recursive: true, force: true }); }
});
