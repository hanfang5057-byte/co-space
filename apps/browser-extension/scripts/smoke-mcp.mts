import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import {
  BRIDGE_PROTOCOL_VERSION,
  MCP_STATUS_METHOD,
} from '../../agent-co-space/native-host-config.ts';
import { AGENT_CO_SPACE_VERSION } from '../../agent-co-space/version.ts';
import { createId } from '@cospace/id';

const app = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const companionDist = path.resolve(app, '../agent-co-space/dist');
const tempRoot = process.platform === 'win32' ? os.tmpdir() : '/tmp';
const home = await mkdtemp(path.join(tempRoot, 'cospace-extension-mcp-'));
const env = { ...process.env, HOME: home };
const host = spawn(
  process.execPath,
  [
    path.join(companionDist, 'native-host/host.mjs'),
    'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/',
  ],
  { env, stdio: ['pipe', 'pipe', 'inherit'] },
);
let frames = Buffer.alloc(0);
const pingWaiter: { resolve?: () => void } = {};
const mcpStatusWaiter: { resolve?: (value: unknown) => void } = {};
let readyCleanup: (() => void) | undefined;
let client: Client | undefined;
host.stdout.on('data', (chunk) => {
  frames = Buffer.concat([frames, chunk]);
  while (frames.length >= 4) {
    const length = frames.readUInt32LE(0);
    if (frames.length < length + 4) return;
    const message = JSON.parse(frames.subarray(4, length + 4).toString('utf8'));
    frames = frames.subarray(length + 4);
    if (
      message.id === 'ping' &&
      message.result?.companionVersion &&
      message.result?.protocolVersion === BRIDGE_PROTOCOL_VERSION &&
      message.result?.negotiatedProtocolVersion === BRIDGE_PROTOCOL_VERSION
    ) {
      pingWaiter.resolve?.();
      continue;
    }
    if (message.kind !== 'mcp-request') continue;
    let result;
    const args = message.args?.kernelArguments || [];
    if (message.method === MCP_STATUS_METHOD) {
      mcpStatusWaiter.resolve?.(message.args);
      result = { accepted: true };
    } else if (message.method === 'readReviewDocument' || message.method === 'readDocument')
      result = {
        id: args[0],
        version: 1,
        revision: 1,
        content: '# Smoke',
        suggestions: [],
        comments: [],
        editable: true,
      };
    else if (message.method === 'readInstructions')
      result = { content: args[0] === 'global' ? 'Global style' : 'Document style', version: 1 };
    else if (message.method === 'listSuggestions')
      result = {
        id: args[0],
        version: 1,
        suggestions: [{ id: 'suggestion-smoke', status: 'pending' }],
      };
    else if (message.method === 'getTreeSnapshot')
      result = {
        treeRevision: 0,
        nodes: [
          {
            id: 'folder-smoke',
            kind: 'folder',
            parentId: null,
            name: 'Smoke',
            sortOrder: 0,
          },
        ],
        documents: [],
      };
    else result = { id: 'doc-smoke', version: 0, content: args[0]?.content };
    const response = Buffer.from(JSON.stringify({ id: message.id, result }));
    const output = Buffer.alloc(response.length + 4);
    output.writeUInt32LE(response.length);
    response.copy(output, 4);
    host.stdin.write(output);
  }
});
try {
  const ready = new Promise<void>((resolve, reject) => {
    pingWaiter.resolve = resolve;
    const timer = setTimeout(() => reject(new Error('Native host ping timed out')), 3000);
    host.once('exit', () => {
      clearTimeout(timer);
      reject(new Error('Native host exited before ping'));
    });
    readyCleanup = () => clearTimeout(timer);
  });
  const ping = Buffer.from(
    JSON.stringify({
      id: 'ping',
      method: 'ping',
      payload: {
        protocolVersion: BRIDGE_PROTOCOL_VERSION,
        minSupportedProtocolVersion: BRIDGE_PROTOCOL_VERSION,
        maxSupportedProtocolVersion: BRIDGE_PROTOCOL_VERSION,
        extensionVersion: 'smoke-test',
      },
    }),
  );
  const frame = Buffer.alloc(ping.length + 4);
  frame.writeUInt32LE(ping.length);
  ping.copy(frame, 4);
  host.stdin.write(frame);
  await ready;
  readyCleanup?.();
  client = new Client({ name: 'cospace-browser-bridge-smoke', version: '1' });
  const runtimeStatus = new Promise<unknown>((resolve, reject) => {
    mcpStatusWaiter.resolve = resolve;
    const timer = setTimeout(() => reject(new Error('MCP version handshake timed out')), 8_000);
    readyCleanup = () => clearTimeout(timer);
  });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(companionDist, 'mcp-entry.mjs')],
    cwd: path.resolve(app, '../..'),
    env,
    stderr: 'inherit',
  });
  await client.connect(transport);
  const reportedStatus: unknown = await runtimeStatus;
  readyCleanup?.();
  assert.ok(isRecord(reportedStatus));
  assert.equal(reportedStatus.companionVersion, AGENT_CO_SPACE_VERSION);
  assert.equal(reportedStatus.running, true);
  const listed = await client.listTools();
  assert.ok(listed.tools.some((tool) => tool.name === 'space_document_read'));
  const read = await client.callTool({
    name: 'space_document_read',
    arguments: { id: 'sample-doc' },
  });
  assert.equal(read.isError, undefined, JSON.stringify(read));
  const readText = firstText(read);
  assert.match(readText, /Smoke/);
  assert.match(readText, /Global style/);
  const suggestion = await client.callTool({
    name: 'space_suggestion_list',
    arguments: { docId: 'sample-doc', suggestionId: 'suggestion-smoke' },
  });
  assert.equal(suggestion.isError, undefined);
  assert.match(firstText(suggestion), /suggestion-smoke/);
  const folders = await client.callTool({ name: 'space_folder_list', arguments: {} });
  assert.equal(folders.isError, undefined);
  assert.match(firstText(folders), /Smoke/);
  const nested = await client.callTool({
    name: 'space_document_create',
    arguments: {
      text: '# Nested through MCP',
      path: 'Smoke',
      operationId: createId(),
    },
  });
  assert.equal(nested.isError, undefined);
  assert.match(firstText(nested), /"path":"Smoke"/);
  const created = await client.callTool({
    name: 'space_document_create',
    arguments: { text: '# Created through MCP', operationId: createId() },
  });
  assert.equal(created.isError, undefined);
  assert.match(firstText(created), /doc-smoke/);
  console.log('MCP tools → Unix socket → Native Messaging host → extension reply: passed.');
} finally {
  try {
    await client?.close();
  } catch {}
  host.kill('SIGTERM');
  await rm(home, { recursive: true, force: true });
}

function firstText(result: unknown): string {
  if (
    !result ||
    typeof result !== 'object' ||
    !('content' in result) ||
    !Array.isArray(result.content)
  )
    throw new Error('MCP response did not contain content');
  const first = result.content[0];
  if (!first || typeof first !== 'object' || !('text' in first) || typeof first.text !== 'string')
    throw new Error('MCP response did not contain a text block');
  return first.text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
