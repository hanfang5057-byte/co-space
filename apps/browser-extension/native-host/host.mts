#!/usr/bin/env node
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdir, chmod, rm } from 'node:fs/promises';
import { AGENT_CO_SPACE_VERSION } from '../../agent-co-space/version.ts';
import {
  BRIDGE_PROTOCOL_MAX_SUPPORTED,
  BRIDGE_PROTOCOL_MIN_SUPPORTED,
  BRIDGE_PROTOCOL_VERSION,
  negotiateBridgeProtocol,
} from '../../agent-co-space/native-host-config.ts';

const extensionOrigin = process.argv[2];
if (!/^chrome-extension:\/\/[a-p]{32}\/$/.test(extensionOrigin || '')) process.exit(2);
let buffer = Buffer.alloc(0);
let nativeReady = false;
const requests = new Map<string, import('node:net').Socket>();
const profile = (process.env.COSPACE_BROWSER_PROFILE || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
const bridgeDir = path.join(os.homedir(), '.cospace-browser-bridge', profile);
const socketPath =
  process.platform === 'win32'
    ? `\\\\.\\pipe\\cospace-browser-${profile}`
    : path.join(bridgeDir, 'bridge.sock');
const clients = new Set<import('node:net').Socket>();
const requestIdPattern =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}
interface CompanionRequest {
  id: string;
  method: string;
  args?: Record<string, unknown>;
}
function parseCompanionRequest(value: unknown): CompanionRequest {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    !requestIdPattern.test(value.id) ||
    typeof value.method !== 'string' ||
    value.method.length > 100 ||
    (value.args !== undefined && !isRecord(value.args))
  )
    throw new Error('Invalid request');
  return {
    id: value.id,
    method: value.method,
    ...(isRecord(value.args) ? { args: value.args } : {}),
  };
}
interface McpReply {
  id: string;
  method?: string;
  payload?: Record<string, unknown>;
  result?: unknown;
  error?: unknown;
}
function parseMcpReply(value: unknown): McpReply | null {
  if (!isRecord(value) || typeof value.id !== 'string') return null;
  if (value.method === 'ping') {
    if (!isRecord(value.payload)) return null;
    return { id: value.id, method: value.method, payload: value.payload };
  }
  if (!requestIdPattern.test(value.id)) return null;
  return {
    id: value.id,
    ...(typeof value.method === 'string' ? { method: value.method } : {}),
    ...('result' in value ? { result: value.result } : {}),
    ...('error' in value ? { error: value.error } : {}),
  };
}
function write(message: unknown): void {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length);
  process.stdout.write(Buffer.concat([header, body]));
}
const bridge = net.createServer((client) => {
  client.setEncoding('utf8');
  clients.add(client);
  let text = '';
  client.on('data', (chunk) => {
    text += chunk;
    if (Buffer.byteLength(text) > 1024 * 1024) {
      client.destroy();
      return;
    }
    let end;
    while ((end = text.indexOf('\n')) >= 0) {
      const line = text.slice(0, end);
      text = text.slice(end + 1);
      try {
        const request = parseCompanionRequest(JSON.parse(line));
        if (!nativeReady) {
          client.write(
            `${JSON.stringify({ id: request.id, error: { code: 'EXTENSION_OFFLINE', message: 'Open the CoSpace extension settings and connect the browser bridge.' } })}\n`,
          );
          continue;
        }
        if (requests.has(request.id)) {
          client.write(
            `${JSON.stringify({ id: request.id, error: { code: 'INVALID_INPUT', message: 'Duplicate bridge request ID.' } })}\n`,
          );
          continue;
        }
        requests.set(request.id, client);
        const message = {
          id: request.id,
          kind: 'mcp-request',
          method: request.method,
          args: request.args,
        };
        if (Buffer.byteLength(JSON.stringify(message)) > 900 * 1024) {
          requests.delete(request.id);
          client.write(
            `${JSON.stringify({ id: request.id, error: { code: 'REQUEST_TOO_LARGE', message: 'This request exceeds the browser bridge message limit.' } })}\n`,
          );
          continue;
        }
        write(message);
      } catch {
        client.destroy();
      }
    }
  });
  client.on('close', () => {
    clients.delete(client);
    for (const [id, owner] of requests) if (owner === client) requests.delete(id);
  });
});
await mkdir(bridgeDir, { recursive: true, mode: 0o700 });
if (process.platform !== 'win32') {
  await chmod(bridgeDir, 0o700);
  const active = await new Promise((resolve, reject) => {
    const probe = net.createConnection(socketPath);
    probe.once('connect', () => {
      probe.destroy();
      resolve(true);
    });
    probe.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNREFUSED' || error.code === 'ENOENT') resolve(false);
      else reject(error);
    });
  });
  if (active) {
    process.stderr.write(
      'CoSpace bridge socket is already owned by another Native Messaging Host.\n',
    );
    process.exit(4);
  }
  await rm(socketPath, { force: true });
  bridge.listen(socketPath, async () => {
    await chmod(socketPath, 0o600);
  });
} else {
  bridge.listen(socketPath);
}
process.stdin.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  while (buffer.length >= 4) {
    const length = buffer.readUInt32LE(0);
    if (length > 1024 * 1024) {
      process.exit(3);
      return;
    }
    if (buffer.length < length + 4) return;
    const raw = buffer.subarray(4, 4 + length);
    buffer = buffer.subarray(4 + length);
    try {
      const request = parseMcpReply(JSON.parse(raw.toString('utf8')));
      if (!request) throw new Error('Invalid message');
      if (request.method === 'ping') {
        const payload = request.payload;
        if (!payload) throw new Error('Invalid ping payload');
        const extensionProtocol =
          payload.minSupportedProtocolVersion !== undefined &&
          payload.maxSupportedProtocolVersion !== undefined &&
          isPositiveInteger(payload.minSupportedProtocolVersion) &&
          isPositiveInteger(payload.maxSupportedProtocolVersion) &&
          payload.maxSupportedProtocolVersion >= payload.minSupportedProtocolVersion
            ? {
                min: payload.minSupportedProtocolVersion,
                max: payload.maxSupportedProtocolVersion,
              }
            : isPositiveInteger(payload.protocolVersion)
              ? {
                  min: payload.protocolVersion,
                  max: payload.protocolVersion,
                }
              : null;
        const negotiation = extensionProtocol
          ? negotiateBridgeProtocol(extensionProtocol)
          : { errorCode: 'BRIDGE_PROTOCOL_MISMATCH' as const };
        if ('errorCode' in negotiation) {
          write({
            id: request.id,
            error: {
              code: negotiation.errorCode,
              message: 'Update the CoSpace browser component shown in the extension settings.',
            },
          });
          continue;
        }
        nativeReady = true;
        write({
          id: request.id,
          result: {
            companionVersion: AGENT_CO_SPACE_VERSION,
            protocolVersion: BRIDGE_PROTOCOL_VERSION,
            negotiatedProtocolVersion: negotiation.protocolVersion,
            minSupportedProtocolVersion: BRIDGE_PROTOCOL_MIN_SUPPORTED,
            maxSupportedProtocolVersion: BRIDGE_PROTOCOL_MAX_SUPPORTED,
            ...(typeof payload.extensionVersion === 'string'
              ? { extensionVersion: payload.extensionVersion }
              : {}),
            extensionOrigin,
          },
        });
      } else if (requestIdPattern.test(request.id || '') && requests.has(request.id)) {
        const client = requests.get(request.id);
        requests.delete(request.id);
        client?.write(
          `${JSON.stringify({ id: request.id, result: request.result, error: request.error })}\n`,
        );
      }
    } catch {
      write({ id: null, error: 'Invalid message' });
    }
  }
});
async function cleanup() {
  nativeReady = false;
  for (const client of clients) client.destroy();
  bridge.close();
  if (process.platform !== 'win32') await rm(socketPath, { force: true });
}
process.stdin.on('end', () => {
  void cleanup();
});
process.stdin.on('error', () => {
  process.exitCode = 1;
  void cleanup();
});
