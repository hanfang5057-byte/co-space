import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import { get as httpGet } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { endpointFile, resolveRuntimeHome } from './rust-runtime-paths.mjs';
import desktop from '../package.json' with { type: 'json' };

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const triples = {
  darwin: { arm64: 'aarch64-apple-darwin' },
  win32: { arm64: 'aarch64-pc-windows-msvc', x64: 'x86_64-pc-windows-msvc' },
  linux: { arm64: 'aarch64-unknown-linux-gnu', x64: 'x86_64-unknown-linux-gnu' },
};
const triple = triples[process.platform]?.[process.arch];
if (!triple) throw new Error(`Unsupported smoke target: ${process.platform}-${process.arch}`);
const tauri = path.join(appDir, 'src-tauri');
const resources = path.join(tauri, 'resources');
const coreRuntime = path.join(resources, 'desktop/runtime');
const daemonBinary = path.join(coreRuntime, `daemon${process.platform === 'win32' ? '.exe' : ''}`);
const mcpBinary = path.join(coreRuntime, `mcp${process.platform === 'win32' ? '.exe' : ''}`);
const legacyServerBundle = path.join(resources, 'desktop/server.bundle.cjs');
const home = await mkdtemp(path.join(os.tmpdir(), 'cospace-desktop-smoke-'));
const dataHomePath = path.join(home, 'data');
let daemon;
let daemonOutput = '';
await mkdir(dataHomePath);
const smokeEnv = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  LOCALAPPDATA: home,
  XDG_DATA_HOME: home,
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitForEndpoint(file, child, getStderr, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try { return JSON.parse(await readFile(file, 'utf8')); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Packaged core exited before readiness: ${getStderr()}`);
    }
    await sleep(100);
  }
  throw new Error(`Packaged core readiness timed out: ${getStderr()}`);
}

function waitForClose(child, timeoutMs = 5_000) {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Process ${child.pid} did not exit`)), timeoutMs);
    child.once('close', () => { clearTimeout(timeout); resolve(); });
  });
}

function requestMcp(runtimeProcess, method, params) {
  const id = runtimeProcess.nextId++;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      runtimeProcess.pending.delete(id);
      reject(new Error(`MCP ${method} timed out`));
    }, 10_000);
    runtimeProcess.pending.set(id, {
      resolve: message => { clearTimeout(timeout); resolve(message); },
      reject: error => { clearTimeout(timeout); reject(error); },
    });
    runtimeProcess.child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}

async function startMcp(rpcToken, url, index) {
  const child = spawn(mcpBinary, [], {
    cwd: resources,
    env: {
      ...smokeEnv,
      COSPACE_DESKTOP_MCP_URL: url,
      COSPACE_DESKTOP_MCP_RPC_TOKEN: rpcToken,
      COSPACE_DESKTOP_MCP_VERSION: desktop.version,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  const client = { child, pending: new Map(), nextId: 1, getStderr: () => stderr };
  const lines = readline.createInterface({ input: child.stdout });
  lines.on('line', line => {
    try {
      const message = JSON.parse(line);
      if (message.id === undefined || message.id === null) return;
      const pending = client.pending.get(message.id);
      if (!pending) return;
      client.pending.delete(message.id);
      pending.resolve(message);
    } catch (error) {
      for (const pending of client.pending.values()) pending.reject(error);
      client.pending.clear();
    }
  });
  child.once('close', code => {
    const error = new Error(stderr || `MCP client ${index} exited with ${code}`);
    for (const pending of client.pending.values()) pending.reject(error);
    client.pending.clear();
  });
  try {
    const initialized = await requestMcp(client, 'initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: `cospace-smoke-${index}`, version: '1' },
    });
    if (initialized.error || initialized.result?.serverInfo?.name !== 'CoSpace'
      || initialized.result?.serverInfo?.version !== desktop.version) {
      throw new Error(`Unexpected MCP initialize response: ${JSON.stringify(initialized)}`);
    }
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} })}\n`);
    const tools = await requestMcp(client, 'tools/list', {});
    if (tools.error || !Array.isArray(tools.result?.tools) || tools.result.tools.length === 0) {
      throw new Error(`MCP tools/list failed: ${JSON.stringify(tools)}`);
    }
    client.toolCount = tools.result.tools.length;
    client.lines = lines;
    return client;
  } catch (error) {
    lines.close();
    child.kill();
    await waitForClose(child).catch(() => {});
    throw error;
  }
}

try {
  await Promise.all([readFile(daemonBinary), readFile(mcpBinary)]);
  const metadata = JSON.parse(await readFile(path.join(coreRuntime, 'package.json'), 'utf8'));
  if (metadata.backend !== 'rust') throw new Error('Desktop runtime package must use the shared Rust core.');
  try {
    await readFile(legacyServerBundle);
    throw new Error('The retired Node WebApp host bundle must not be packaged.');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const dataHome = path.resolve(dataHomePath);
  const runtimeHome = resolveRuntimeHome({ dataHome, env: smokeEnv });
  daemon = spawn(daemonBinary, [], {
    cwd: resources,
    env: {
      ...smokeEnv,
      COSPACE_DATA_HOME: dataHome,
      COSPACE_RUNTIME_HOME: runtimeHome,
      COSPACE_VERSION_HOME: coreRuntime,
      COSPACE_PACKAGE_VERSION: desktop.version,
      COSPACE_NATIVE_MANAGER: '1',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  daemon.stdout.setEncoding('utf8').on('data', chunk => { daemonOutput += chunk; });
  daemon.stderr.setEncoding('utf8').on('data', chunk => { daemonOutput += chunk; });
  const endpoint = await waitForEndpoint(endpointFile(runtimeHome), daemon, () => daemonOutput);
  const baseUrl = `http://${endpoint.host}:${endpoint.port}/`;
  const healthResponse = await fetch(new URL('__cospace/health', baseUrl));
  const health = await healthResponse.json();
  if (healthResponse.status !== 200 || health.version !== desktop.version || health.updaterEnabled !== false || health.implementation !== 'rust') {
    throw new Error(`Packaged core health check failed: ${JSON.stringify(health)}`);
  }

  const secrets = JSON.parse(await readFile(path.join(runtimeHome, 'secrets.json'), 'utf8'));
  const page = await fetch(baseUrl);
  const html = await page.text();
  const sessionMatch = html.match(/window\.__COSPACE_UI_SESSION_ID__="([0-9a-f-]{36})"/i);
  if (page.status !== 200 || !html.includes('app.js') || !html.includes('COSPACE_LOCAL_TOKEN') || !sessionMatch) {
    throw new Error('Packaged Desktop page or UI session bootstrap is missing.');
  }
  const sessionId = sessionMatch[1];
  const session = action => fetch(new URL('__cospace/ui/session', baseUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cospace-token': secrets.uiToken },
    body: JSON.stringify({ action, id: sessionId }),
  });
  if (!(await session('open')).ok) throw new Error('Packaged UI session could not be opened.');

  const wrongHost = await new Promise((resolve, reject) => {
    const request = new URL(baseUrl);
    const req = httpGet(request, { headers: { host: 'attacker.invalid' } }, response => {
      response.resume();
      resolve(response.statusCode);
    });
    req.on('error', reject);
  });
  if (wrongHost !== 403) throw new Error('Packaged core accepted an untrusted Host header.');
  const denied = await fetch(new URL('cospace-api', baseUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: 'https://attacker.invalid' },
    body: JSON.stringify({ method: 'listDocuments', args: {} }),
  });
  if (denied.status !== 403) throw new Error('Packaged core accepted an unauthenticated or untrusted API request.');
  const api = await fetch(new URL('cospace-api', baseUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-cospace-token': secrets.uiToken, origin: baseUrl.slice(0, -1) },
    body: JSON.stringify({ method: 'listDocuments', args: {} }),
  });
  const apiBody = await api.json();
  if (api.status !== 200 || !Array.isArray(apiBody.result)) throw new Error('Packaged core document API smoke check failed.');

  const clients = await Promise.all([1, 2].map(index => startMcp(secrets.rpcToken, baseUrl, index)));
  try {
    const deadline = Date.now() + 5_000;
    let active = 0;
    while (Date.now() < deadline) {
      const status = await fetch(new URL('__cospace/health', baseUrl)).then(response => response.json());
      active = status.activeMcpClients;
      if (active === 2 && status.activeUiSessions === 1) break;
      await sleep(100);
    }
    if (active !== 2) throw new Error(`Expected two active MCP sessions on one core, got ${active}.`);
    const simultaneous = await fetch(new URL('__cospace/health', baseUrl)).then(response => response.json());
    if (simultaneous.activeUiSessions !== 1) throw new Error(`Expected one active UI session alongside MCP, got ${simultaneous.activeUiSessions}.`);
  } finally {
    await Promise.all(clients.map(async client => {
      client.lines.close();
      client.child.stdin.end();
      await waitForClose(client.child);
    }));
    if (!(await session('close')).ok) throw new Error('Packaged UI session could not be closed.');
  }
  const closedHealth = await fetch(new URL('__cospace/health', baseUrl)).then(response => response.json());
  if (closedHealth.activeMcpClients !== 0 || closedHealth.activeUiSessions !== 0) throw new Error('UI or MCP sessions were not released after their clients exited.');
  if (endpoint.pid !== daemon.pid) throw new Error('The MCP connections replaced the shared core process.');
  console.log(`Packaged shared core smoke passed: HTTP ${healthResponse.status}, authenticated UI/API, one UI session plus two MCP clients on one daemon, ${clients[0].toolCount} tools.`);
} finally {
  if (typeof daemon !== 'undefined' && daemon.exitCode === null && daemon.signalCode === null) {
    const closed = waitForClose(daemon);
    daemon.kill();
    await closed.catch(() => {});
  }
  await rm(home, { recursive: true, force: true });
}
