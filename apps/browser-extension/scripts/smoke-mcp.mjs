import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const home = await mkdtemp(path.join(os.tmpdir(), 'cospace-extension-mcp-'));
const env = { ...process.env, HOME: home };
const host = spawn(process.execPath, [path.join(app, 'native-host/host.mjs'), 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/'], { env, stdio: ['pipe', 'pipe', 'inherit'] });
let frames = Buffer.alloc(0), pingResolve, readyCleanup;
let client;
host.stdout.on('data', chunk => {
  frames = Buffer.concat([frames, chunk]);
  while (frames.length >= 4) {
    const length = frames.readUInt32LE(0);
    if (frames.length < length + 4) return;
    const message = JSON.parse(frames.subarray(4, length + 4).toString('utf8'));
    frames = frames.subarray(length + 4);
    if (message.id === 'ping' && message.result?.hostVersion) { pingResolve?.(); continue; }
    if (message.kind !== 'mcp-request') continue;
    let result;
    if (message.method === 'readDocument') result = { id: message.args.id, version: 1, revision: 1, content: '# Smoke', suggestions: [], comments: [], editable: true };
    else if (message.method === 'readCollaboration') result = { global: { content: 'Global style', version: 1 }, document: { content: 'Document style', version: 2 } };
    else if (message.method === 'listSuggestions') result = { id: message.args.id, version: 1, suggestions: [{ id: 'suggestion-smoke', status: 'pending' }] };
    else result = { id: 'doc-smoke', version: 0, content: message.args.content };
    const response = Buffer.from(JSON.stringify({ id: message.id, result }));
    const output = Buffer.alloc(response.length + 4); output.writeUInt32LE(response.length); response.copy(output, 4); host.stdin.write(output);
  }
});
try {
  const ready = new Promise((resolve, reject) => {
    pingResolve = resolve;
    const timer = setTimeout(() => reject(new Error('Native host ping timed out')), 3000);
    host.once('exit', () => { clearTimeout(timer); reject(new Error('Native host exited before ping')); });
    readyCleanup = () => clearTimeout(timer);
  });
  const ping = Buffer.from(JSON.stringify({ id: 'ping', method: 'ping' }));
  const frame = Buffer.alloc(ping.length + 4); frame.writeUInt32LE(ping.length); ping.copy(frame, 4); host.stdin.write(frame);
  await ready; readyCleanup?.();
  client = new Client({ name: 'cospace-browser-bridge-smoke', version: '1' });
  const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(app, 'mcp-entry.mjs')], cwd: path.resolve(app, '../..'), env, stderr: 'inherit' });
  await client.connect(transport);
  const listed = await client.listTools();
  assert.ok(listed.tools.some(tool => tool.name === 'space_document_read'));
  const read = await client.callTool({ name: 'space_document_read', arguments: { id: 'sample-doc' } });
  assert.equal(read.isError, undefined);
  assert.match(read.content[0].text, /Smoke/);
  assert.match(read.content[0].text, /Global style/);
  const suggestion = await client.callTool({ name: 'space_suggestion_get', arguments: { docId: 'sample-doc', suggestionId: 'suggestion-smoke' } });
  assert.equal(suggestion.isError, undefined);
  assert.match(suggestion.content[0].text, /suggestion-smoke/);
  const created = await client.callTool({ name: 'space_document_create', arguments: { text: '# Created through MCP', operationId: crypto.randomUUID() } });
  assert.equal(created.isError, undefined);
  assert.match(created.content[0].text, /doc-smoke/);
  console.log('MCP tools → Unix socket → Native Messaging host → extension reply: passed.');
} finally {
  try { await client?.close(); } catch {}
  host.kill('SIGTERM');
  await rm(home, { recursive: true, force: true });
}
