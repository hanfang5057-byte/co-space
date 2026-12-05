import test from 'node:test';
import assert from 'node:assert/strict';
import { cp, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const exec = promisify(execFile);
test('isolated Local Server MCP starts a shared daemon and exposes a document URL', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-packaged-'));
  const app = path.join(root, 'package');
  const env = { ...process.env, COSPACE_WEB_HOME: path.join(root, 'data'), XDG_DATA_HOME: path.join(root, 'runtime'), HOME: root };
  await cp('apps/local-server/bin', path.join(app, 'bin'), { recursive: true });
  await cp('apps/local-server/dist', path.join(app, 'dist'), { recursive: true });
  await cp('apps/local-server/package.json', path.join(app, 'package.json'));
  const command = path.join(app, 'bin/cospace-local.js');
  const client = new Client({ name: 'packaged-test', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [command, 'mcp'], env }));
    const result = await client.callTool({ name: 'space_document_create', arguments: { text: '# Local', operationId: 'isolated-create' } });
    assert.equal(result.isError, undefined);
    const document = JSON.parse(result.content[0].text);
    assert.match(document.reviewUrl, /^http:\/\/127\.0\.0\.1:\d+\//);
    const page = await fetch(document.reviewUrl);
    assert.equal(page.status, 200);
    const html = await page.text();
    assert.match(html, /__COSPACE_UI_SESSION_ID__/);
    await client.close();
    // Closing the browser session allows the manual stop command to complete.
    const endpoint = new URL(document.reviewUrl);
    const token = html.match(/window\.__COSPACE_LOCAL_TOKEN__=("[^"]+")/);
    const session = html.match(/window\.__COSPACE_UI_SESSION_ID__=("[^"]+")/);
    assert.ok(token && session);
    await fetch(new URL('/__cospace/ui/session', endpoint), { method: 'POST', headers: { 'content-type': 'application/json', 'x-cospace-token': JSON.parse(token[1]) }, body: JSON.stringify({ id: JSON.parse(session[1]), action: 'close' }) });
    await exec(process.execPath, [command, 'service', 'stop'], { env });
  } finally {
    await client.close().catch(() => {});
    await exec(process.execPath, [command, 'service', 'stop'], { env }).catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});
