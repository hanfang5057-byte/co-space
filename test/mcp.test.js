import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createServices, SpaceService } from './support/node-services.js';
import { createMcpServer } from '../packages/transport-mcp/server.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { publicError } from '../packages/transport-mcp/handlers.js';
import { startStdioMcp } from '../packages/local-runtime/src/mcp-client.js';

test('local service startup and RPC failures retain actionable public error codes', () => {
  for (const code of ['LOCAL_SERVER_UNAVAILABLE','LOCAL_SERVER_START_TIMEOUT','LOCAL_SERVER_PROTOCOL_MISMATCH','LOCAL_SERVER_VERSION_MISMATCH','DATA_LAYOUT_MISMATCH','DATA_LAYOUT_MIGRATION_REQUIRED','SERVICE_STATE_UNCERTAIN','LOCAL_SERVER_REQUEST_FAILED']) {
    assert.equal(publicError(Object.assign(new Error('safe detail'),{code})).code,code);
  }
});

const payload = result => {
  const block = result?.content?.find(item => item.type === 'text');
  assert.ok(block, 'MCP result has a text block');
  return JSON.parse(block.text);
};

const call = async (client, name, args = {}) => {
  const result = await client.callTool({ name, arguments: args });
  const body = payload(result);
  assert.equal(result.isError, undefined, `${name}: ${JSON.stringify(body)}`);
  return body;
};

async function connectMcp(home, client) {
  const services = createServices(home);
  const server = createMcpServer(services.space, services.collaboration, { documentLinkFor: id => `dsh-resource://space/${encodeURIComponent(id)}` });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return async () => {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    services.collaboration.close();
    services.space.close();
  };
}

test('MCP tools await asynchronous Local Server services', async () => {
  const documents = new Map();
  const service = {
    async createDocument({ content, operationId }) { const id = `daemon-${operationId}`; const document = { id, content, version: 0, title: 'Async', comments: [] }; documents.set(id, document); return document; },
    async readDocument(id) { return documents.get(id); },
    async propose(input) { return { suggestion: input }; },
    async listSuggestions(id) { return { id, suggestions: [{ id: 1, status: 'pending' }] }; },
  };
  const server = createMcpServer(service, null, {
    reviewUrl: 'http://127.0.0.1:43127/',
    documentLinkFor: id => `dsh-resource://space/${encodeURIComponent(id)}`,
  });
  const client = new Client({ name: 'async-test', version: '1.0.0' });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const created = await call(client, 'space_document_create', { text: '# Async', operationId: 'async-create' });
    assert.match(created.id, /^daemon-async-create$/);
    assert.equal(created.reference, `space:${created.id}`);
    assert.equal(new URL(created.reviewUrl).searchParams.get('document'), created.id);
    assert.equal(created.documentLink, `dsh-resource://space/${encodeURIComponent(created.id)}`);
    const read = await call(client, 'space_document_read', { id: created.reference });
    assert.equal(read.content, '# Async');
    assert.equal(read.reviewUrl, created.reviewUrl);
    assert.equal(read.documentLink, created.documentLink);
    assert.equal((await call(client, 'space_suggestion_list', { docId: created.reference })).reference, created.reference);
    const proposed = await call(client, 'space_suggest', { docId: created.reference, baseVersion: 0, from: 0, to: 0, expected: '', replacement: 'x', operationId: 'async-suggest' });
    assert.equal(proposed.suggestion.replacement, 'x');
    assert.equal(proposed.reviewUrl, created.reviewUrl);
    assert.equal(proposed.documentLink, created.documentLink);
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  }
});

test('blocked MCP remains available and returns protocol guidance without connecting to the daemon', async () => {
  const blockedError = Object.assign(new Error('The CoSpace service protocol is incompatible. Upgrade or restart CoSpace, then reconnect the Agent.'), { code: 'LOCAL_SERVER_PROTOCOL_MISMATCH' });
  const client = new Client({ name: 'protocol-gate-test', version: '1.0.0' });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  let handle;
  try {
    handle = await startStdioMcp({ url: 'http://127.0.0.1:1/', rpcToken: 'unused', pluginBehind: true, version: '0.3.0' }, { packageVersion: '0.2.6-rc.2', blockedError, transport: serverTransport });
    await client.connect(clientTransport);
    const result = await client.callTool({ name: 'space_document_read', arguments: { id: 'doc-1' } });
    const body = payload(result);
    assert.equal(result.isError, true);
    assert.equal(body.error.code, 'LOCAL_SERVER_PROTOCOL_MISMATCH');
    assert.match(body.error.message, /Upgrade or restart CoSpace/);
  } finally {
    await client.close().catch(() => {});
    await handle?.close().catch(() => {});
  }
});

test('MCP forwards RPC protocol mismatch without opening a session', async () => {
  let toolRequests = 0;
  let sessionRequests = 0;
  const daemon = createServer((req, res) => {
    if (req.url === '/__cospace/mcp/session') {
      sessionRequests++;
      res.writeHead(404);
      res.end('{}');
      return;
    }
    if (req.url === '/__cospace/mcp/rpc') toolRequests++;
    res.writeHead(409, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code: 'LOCAL_SERVER_PROTOCOL_MISMATCH', message: 'Update to a compatible package.' } }));
  });
  await new Promise(resolve => daemon.listen(0, '127.0.0.1', resolve));
  const address = daemon.address();
  const client = new Client({ name: 'protocol-handshake-test', version: '1.0.0' });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  let handle;
  try {
    handle = await startStdioMcp({ url: `http://127.0.0.1:${address.port}/`, rpcToken: 'test-token' }, { packageVersion: '0.2.6-rc.2', transport: serverTransport });
    await client.connect(clientTransport);
    const result = await client.callTool({ name: 'space_document_read', arguments: { id: 'doc-1' } });
    const body = payload(result);
    assert.equal(result.isError, true);
    assert.equal(body.error.code, 'LOCAL_SERVER_PROTOCOL_MISMATCH');
    assert.match(body.error.message, /compatible package/);
    assert.equal(toolRequests, 1);
    assert.equal(sessionRequests, 0);
  } finally {
    await client.close().catch(() => {});
    await handle?.close().catch(() => {});
    await new Promise(resolve => daemon.close(resolve));
  }
});

test('MCP forwards agent calls to a protocol-compatible newer daemon', async () => {
  const methods = [];
  const daemon = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    res.writeHead(200, { 'content-type': 'application/json' });
    if (req.url === '/__cospace/mcp/session') {
      res.end(JSON.stringify({ result: { ok: true } }));
      return;
    }
    if (req.url === '/__cospace/mcp/rpc') {
      methods.push(body.method);
      const result = body.method === 'readDocument'
        ? { id: 'doc-1', content: '# Compatible', version: 1, comments: [] }
        : null;
      res.end(JSON.stringify({ result }));
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise(resolve => daemon.listen(0, '127.0.0.1', resolve));
  const client = new Client({ name: 'compatible-newer-daemon-test', version: '1.0.0' });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  let handle;
  try {
    const address = daemon.address();
    handle = await startStdioMcp({ url: `http://127.0.0.1:${address.port}/`, rpcToken: 'test-token', pluginBehind: true, version: '0.3.0' }, {
      packageVersion: '0.2.6-rc.2', transport: serverTransport,
    });
    await client.connect(clientTransport);
    const result = await client.callTool({ name: 'space_document_read', arguments: { id: 'doc-1' } });
    const body = payload(result);
    assert.equal(result.isError, undefined);
    assert.equal(body.content, '# Compatible');
    assert.deepEqual(methods, ['readDocument', 'readInstructions']);
  } finally {
    await client.close().catch(() => {});
    await handle?.close().catch(() => {});
    await new Promise(resolve => daemon.close(resolve));
  }
});

test('the Space MCP server scopes tools to named documents and processes comments', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-mcp-'));
  const client = new Client({ name: 'space-test', version: '1.0.0' });
  let close;
  try {
    close = await connectMcp(home, client);

    const tools = await client.listTools();
    const names = tools.tools.map(tool => tool.name);
    for (const name of ['space_document_create', 'space_document_read', 'space_suggest', 'space_suggestion_list', 'space_suggest_batch']) {
      assert.ok(names.includes(name), `missing ${name}`);
    }
    assert.equal(names.includes('space_list'), false);
    assert.equal(names.includes('space_documents'), false);
    assert.equal(Object.hasOwn(tools.tools.find(tool => tool.name === 'space_document_create').inputSchema.properties, 'id'), false);

    const created = await call(client, 'space_document_create', {
      text: '# Agent document\n\nHello world',
      operationId: 'agent-create-1',
    });
    assert.match(created.id, /^doc-[0-9a-f-]{36}$/);
    assert.equal(created.reference, `space:${encodeURIComponent(created.id)}`);
    assert.equal(created.documentLink, `dsh-resource://space/${encodeURIComponent(created.id)}`);
    assert.equal(created.title, 'Agent document');

    // Retrying the operation replays the same daemon-generated document ID.
    const replayed = await call(client, 'space_document_create', {
      text: '# Agent document\n\nHello world',
      operationId: 'agent-create-1',
    });
    assert.equal(replayed.id, created.id);
    const commentService = new SpaceService(home);
    const comment = commentService.createComment({ docId: created.id, quote: 'world', body: 'Clarify the ending', anchor: { from: 24, to: 29, version: 0 } });
    commentService.close();

    const read = await call(client, 'space_document_read', { id: created.reference });
    assert.equal(read.version, 0);
    assert.match(read.content, /Hello world/);
    assert.equal(read.comments.length, 1);
    assert.equal(read.comments[0].id, comment.id);

    const from = read.content.indexOf('world');
    const proposed = await call(client, 'space_suggest', {
      docId: created.reference,
      baseVersion: read.version,
      from,
      to: from + 'world'.length,
      expected: 'world',
      replacement: 'Space',
      commentId: comment.id,
      operationId: 'agent-suggest-1',
    });
    assert.equal(proposed.suggestion.expected, 'world');

    const withProcessing = await call(client, 'space_document_read', { id: created.id });
    assert.equal(withProcessing.comments[0].status, 'processed');
    assert.equal(withProcessing.comments[0].body, 'Clarify the ending');
    assert.equal(withProcessing.comments[0].quote, 'world');
    assert.equal('processing' in withProcessing.comments[0], false);
    assert.equal('requestId' in withProcessing.comments[0], false);

    const pending = await call(client, 'space_suggestion_list', { docId: created.id, status: 'pending' });
    assert.equal(pending.suggestions.length, 1);
    assert.equal(pending.suggestions[0].id, proposed.suggestion.id);
    assert.equal(pending.suggestions[0].status, 'pending');

    // The user accepts in the UI; the Agent can then observe the decision.
    const service = new SpaceService(home);
    try {
      service.decide({ docId: created.id, suggestionId: proposed.suggestion.id, decision: 'accept', operationId: 'user-accept-1' });
    } finally {
      service.close();
    }
    const decided = await call(client, 'space_suggestion_list', { docId: created.id });
    assert.equal(decided.suggestions[0].status, 'accepted');
    const accepted = await call(client, 'space_document_read', { id: created.id });
    assert.equal(accepted.content, '# Agent document\n\nHello Space');
    assert.equal(accepted.comments[0].status, 'processed');
    assert.equal('processing' in accepted.comments[0], false);
  } finally {
    if (close) await close(); else await client.close().catch(() => {});
    rmSync(home, { recursive: true, force: true });
  }
});

test('space_suggest links a comment and settles it one suggestion at a time', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-mcp-link-'));
  const client = new Client({ name: 'space-link-test', version: '1.0.0' });
  let close;
  try {
    close = await connectMcp(home, client);
    const created = await call(client, 'space_document_create', { text: '# Link\n\nOne two', operationId: 'link-create' });
    const service = new SpaceService(home);
    let comment;
    try {
      comment = service.createComment({ docId: created.id, quote: 'One', body: 'Be specific', anchor: { from: 8, to: 11, version: 0 } });
    } finally { service.close(); }

    const first = await call(client, 'space_suggest', {
      docId: created.reference, baseVersion: 0, from: 8, to: 11, expected: 'One', replacement: 'First',
      operationId: 'link-suggest-1', commentId: comment.id,
    });
    assert.equal(first.comment.commentId, comment.id);
    assert.deepEqual(first.comment.suggestionIds, [first.suggestion.id]);
    assert.equal(first.comment.replay, false);

    // A comment that needs two edits settles through two suggestions.
    const second = await call(client, 'space_suggest', {
      docId: created.reference, baseVersion: 0, from: 12, to: 15, expected: 'two', replacement: 'Second',
      operationId: 'link-suggest-2', commentId: comment.id,
    });
    assert.deepEqual(second.comment.suggestionIds, [first.suggestion.id, second.suggestion.id].sort((a, b) => a - b));

    // Retrying the same suggestion is a replay, not a duplicate link.
    const replay = await call(client, 'space_suggest', {
      docId: created.reference, baseVersion: 0, from: 8, to: 11, expected: 'One', replacement: 'First',
      operationId: 'link-suggest-1', commentId: comment.id,
    });
    assert.equal(replay.suggestion.id, first.suggestion.id);
    assert.equal(replay.comment.replay, true);
    assert.deepEqual(replay.comment.suggestionIds, second.comment.suggestionIds);

    const check = new SpaceService(home);
    try {
      const [linked] = check.listComments(created.id);
      assert.equal(linked.status, 'processed');
      assert.deepEqual(linked.processing.suggestionIds, second.comment.suggestionIds);
    } finally { check.close(); }

    const read = await call(client, 'space_document_read', { id: created.reference });
    assert.equal(read.comments.length, 1);
    assert.equal(read.comments[0].status, 'processed');

    const before = (await call(client, 'space_suggestion_list', { docId: created.id })).suggestions.length;
    const missing = await client.callTool({ name: 'space_suggest', arguments: {
      docId: created.reference, baseVersion: 0, from: 0, to: 0, expected: '', replacement: 'X',
      operationId: 'link-suggest-3', commentId: 'comment-that-does-not-exist',
    } });
    assert.equal(missing.isError, true);
    assert.equal(payload(missing).error.code, 'COMMENT_NOT_FOUND');
    const after = (await call(client, 'space_suggestion_list', { docId: created.id })).suggestions.length;
    assert.equal(after, before);
  } finally {
    if (close) await close(); else await client.close().catch(() => {});
    rmSync(home, { recursive: true, force: true });
  }
});
