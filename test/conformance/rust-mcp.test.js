import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

test('Rust MCP stdio shares the Rust HTTP review service', async () => {
  const root = mkdtempSync(join(tmpdir(), 'cospace-rust-mcp-'));
  const web = join(root, 'web'); mkdirSync(web); writeFileSync(join(web, 'index.html'), '<!--COSPACE_TOKEN-->');
  const daemon = spawn(resolve('target/debug/http_conformance'), [join(root, 'data'), web], { stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(daemon, 'exit');
  const lines = createInterface({ input: daemon.stdout });
  const client = new Client({ name: 'test', version: '1.0' });
  try {
    const [address] = await once(lines, 'line');
    const base = `http://${address}/`;
    await client.connect(new StdioClientTransport({ command: resolve('target/debug/cospace-transport-mcp'), env: { ...process.env, COSPACE_DESKTOP_MCP_URL: base, COSPACE_DESKTOP_MCP_RPC_TOKEN: 'test-rpc-token', COSPACE_DESKTOP_MCP_VERSION: 'test' } }));
    const tools = (await client.listTools()).tools;
    assert.equal(tools.length, 10);
    assert.ok(!tools.some(tool => tool.name.includes('decide')));
    const invoke = async (name, args) => {
      const result = await client.callTool({ name, arguments: args });
      return { error: !!result.isError, body: JSON.parse(result.content[0].text) };
    };
    const created = await invoke('space_document_create', { text: '# 标题\n\nhello 😀', operationId: 'create' });
    assert.equal(created.error, false);
    const read = await invoke('space_document_read', { id: created.body.reference });
    assert.equal(read.body.content, '# 标题\n\nhello 😀');
    const from = read.body.content.indexOf('hello');
    const range = await invoke('space_document_read_range', { docId: created.body.reference, version: 0, from, to: from + 5 });
    assert.equal(range.body.content, 'hello');
    const found = await invoke('space_document_find', { docId: created.body.reference, version: 0, query: 'hello' });
    assert.equal(found.body.items[0].from, from);
    const proposal = await invoke('space_suggest', { docId: created.body.reference, baseVersion: 0, from, to: from + 5, expected: 'hello', replacement: 'world', operationId: 'suggest' });
    assert.equal(proposal.error, false);
    const invalid = await client.callTool({ name: 'space_suggest', arguments: { docId: created.body.reference } });
    assert.equal(invalid.isError, true);
  } finally {
    await client.close().catch(() => {}); lines.close();
    if (daemon.exitCode === null && daemon.signalCode === null) daemon.kill('SIGTERM');
    await exited.catch(() => {}); rmSync(root, { recursive: true, force: true });
  }
});
