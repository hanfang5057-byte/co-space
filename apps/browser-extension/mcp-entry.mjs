import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { mkdir, chmod } from 'node:fs/promises';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { createMcpServer } from '../../packages/transport-mcp/server.js';
import { packKernelArguments } from '../../packages/transport-mcp/kernel-bridge.js';
import { AGENT_CO_SPACE_VERSION } from '../agent-co-space/version.js';

const profile = (process.env.COSPACE_BROWSER_PROFILE || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
const bridgeDir = path.join(os.homedir(), '.cospace-browser-bridge', profile);
const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\cospace-browser-${profile}` : path.join(bridgeDir, 'bridge.sock');
const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
await mkdir(bridgeDir, { recursive: true, mode: 0o700 });
if (process.platform !== 'win32') await chmod(bridgeDir, 0o700);

function call(method, args = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(socketPath);
    let text = '';
    const id = crypto.randomUUID();
    socket.setEncoding('utf8');
    socket.once('connect', () => {
      if (!requestIdPattern.test(id)) { socket.destroy(); reject(Object.assign(new Error('Invalid bridge request ID.'), { code: 'INVALID_INPUT' })); return; }
      socket.write(`${JSON.stringify({ id, method, args })}\n`);
    });
    socket.on('data', chunk => {
      text += chunk;
      if (Buffer.byteLength(text) > 1024 * 1024) { socket.destroy(); reject(Object.assign(new Error('Browser bridge response is too large.'), { code: 'RESULT_TOO_LARGE' })); return; }
      const end = text.indexOf('\n');
      if (end < 0) return;
      try {
        const response = JSON.parse(text.slice(0, end));
        socket.end();
        if (response.id !== id) { reject(Object.assign(new Error('Invalid bridge response'), { code: 'INVALID_INPUT' })); return; }
        if (response.error) reject(Object.assign(new Error(response.error.message), { code: response.error.code }));
        else resolve(response.result);
      } catch (error) { socket.destroy(); reject(error); }
    });
    socket.setTimeout(15000, () => { socket.destroy(); reject(Object.assign(new Error('Browser extension did not respond.'), { code: 'EXTENSION_OFFLINE' })); });
    socket.once('error', () => reject(Object.assign(new Error('Browser extension is offline. Open the CoSpace extension settings and connect the bridge.'), { code: 'EXTENSION_OFFLINE' })));
  });
}

function proxyCall(method, args) {
  return call(String(method), packKernelArguments(args));
}
const service = new Proxy({}, { get: (_target, method) => (...args) => proxyCall(method, args) });
const collaboration = { readInstructions: docId => call('readCollaboration', { docId }) };
const handle = serveStdio(() => createMcpServer(service, collaboration, { serverVersion: AGENT_CO_SPACE_VERSION }), { transport: new StdioServerTransport() });
let closing;
async function close() {
  if (closing) return closing;
  closing = (async () => {
    try { await handle.close(); } catch {}
  })();
  return closing;
}
process.once('SIGINT', close);
process.once('SIGTERM', close);
process.stdin.once('end', close);
