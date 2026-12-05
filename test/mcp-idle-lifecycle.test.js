import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const exec = promisify(execFile);
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

test('stdio MCP idle timeout starts on real tool activity and then closes the session', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-mcp-idle-'));
  const env = {
    ...process.env,
    HOME: root,
    XDG_DATA_HOME: path.join(root, 'xdg'),
    COSPACE_WEB_HOME: path.join(root, 'data'),
    COSPACE_MCP_IDLE_TIMEOUT_MS: '2500',
    COSPACE_DAEMON_IDLE_TIMEOUT_MS: '1500',
  };
  const command = path.resolve('apps/local-server/bin/cospace-local.js');
  const transport = new StdioClientTransport({ command: process.execPath, args: [command, 'mcp'], env });
  const client = new Client({ name: 'idle-lifecycle-test', version: '1.0.0' });
  let closed = false;
  transport.onclose = () => { closed = true; };
  try {
    await client.connect(transport);
    await wait(160);
    const created = await client.callTool({ name: 'space_document_create', arguments: { text: '# Idle', operationId: 'idle-create' } });
    assert.equal(created.isError, undefined);
    await wait(2250);
    assert.equal(closed, false, 'tool request should reset the idle timeout');
    await client.ping();
    // Leave a broad scheduling margin after the original deadline. A ping must
    // not restart it, and CI event-loop contention should not make this flaky.
    await wait(650);
    assert.equal(closed, true, 'MCP ping should not reset the idle timeout');
  } finally {
    await client.close().catch(() => {});
    await exec(process.execPath, [command, 'service', 'stop'], { env }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});
