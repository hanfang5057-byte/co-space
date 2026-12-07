import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createServices, SpaceService } from './support/node-services.ts';
import { createMcpServer } from '../packages/transport-mcp/server.ts';
import { createToolSpecs } from '../packages/transport-mcp/handlers.ts';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

type McpToolResult = Awaited<ReturnType<Client['callTool']>>;
type JsonRecord = Record<string, unknown>;
function stringField(value: JsonRecord, key: string): string {
  const field = value[key];
  if (typeof field !== 'string') throw new TypeError(`Expected ${key} to be a string`);
  return field;
}
function recordField(value: JsonRecord, key: string): JsonRecord {
  const field = value[key];
  if (typeof field !== 'object' || field === null || Array.isArray(field)) {
    throw new TypeError(`Expected ${key} to be an object`);
  }
  return Object.fromEntries(Object.entries(field));
}
const payload = (result: McpToolResult) => {
  const content = result?.content as Array<{ type: string; text?: string }> | undefined;
  const block = content?.find((item: { type: string; text?: string }) => item.type === 'text');
  assert.ok(block, 'MCP result has a text block');
  return JSON.parse(block.text ?? '');
};
const call = async (client: Client, name: string, args: JsonRecord = {}) => {
  const result = await client.callTool({ name, arguments: args });
  const body = payload(result);
  assert.equal(result.isError, undefined, `${name}: ${JSON.stringify(body)}`);
  return body;
};

test('Agent write tools generate operation IDs by default and allow explicit replay keys', async () => {
  const received: Partial<Record<'create' | 'propose' | 'batch', JsonRecord>> = {};
  const tools = createToolSpecs({
    async createDocument(input: JsonRecord) {
      received.create = input;
      return { id: 'doc-generated', version: 0, title: 'Draft' };
    },
    async propose(input: JsonRecord) {
      received.propose = input;
      return { docId: stringField(input, 'docId'), suggestion: { id: 'suggestion-generated' } };
    },
    async proposeBatchWithComment(input: JsonRecord) {
      received.batch = input;
      return { docId: stringField(input, 'docId'), results: [] };
    },
  });
  const createTool = tools.get('space_document_create');
  assert.ok(createTool);
  assert.equal(createTool.inputSchema.operationId?.safeParse(undefined).success, true);
  await createTool.execute({ text: '# Draft' });
  assert.match(
    stringField(recordField(received, 'create'), 'operationId'),
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i,
  );
  const suggestTool = tools.get('space_suggest');
  assert.ok(suggestTool);
  await suggestTool.execute({
    docId: 'doc-1',
    baseVersion: 0,
    from: 0,
    to: 1,
    expected: 'a',
    replacement: 'b',
    operationId: 'caller-key',
  });
  assert.equal(stringField(recordField(received, 'propose'), 'operationId'), 'caller-key');
  const batchTool = tools.get('space_suggest_batch');
  assert.ok(batchTool);
  await batchTool.execute({
    docId: 'doc-1',
    baseVersion: 0,
    suggestions: [
      { from: 0, to: 1, expected: 'a', replacement: 'b' },
      { from: 2, to: 3, expected: 'c', replacement: 'd' },
    ],
  });
  const batch = recordField(received, 'batch');
  const suggestions = batch.suggestions;
  assert.ok(Array.isArray(suggestions));
  assert.equal(suggestions.length, 2);
  assert.ok(
    suggestions.every(
      (item: unknown) =>
        typeof item === 'object' &&
        item !== null &&
        'operationId' in item &&
        typeof item.operationId === 'string' &&
        /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(item.operationId),
    ),
  );
  assert.notEqual(
    stringField(suggestions[0] as JsonRecord, 'operationId'),
    stringField(suggestions[1] as JsonRecord, 'operationId'),
  );
});
async function connectMcp(home: string, client: Client): Promise<() => Promise<void>> {
  const services = createServices(home);
  const server = createMcpServer(services.space, services.collaboration, {
    documentLinkFor: (id: string) => `dsh-resource://space/${encodeURIComponent(id)}`,
  });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return async () => {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    services.collaboration.close();
    services.space.close();
  };
}

test('the Space MCP server scopes tools to named documents and processes comments', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-mcp-'));
  const client = new Client({ name: 'space-test', version: '1.0.0' });
  let close: (() => Promise<void>) | undefined;
  try {
    close = await connectMcp(home, client);

    const tools = await client.listTools();
    const names = tools.tools.map((tool) => tool.name);
    for (const name of [
      'space_document_create',
      'space_document_read',
      'space_suggest',
      'space_suggestion_list',
      'space_suggest_batch',
    ]) {
      assert.ok(names.includes(name), `missing ${name}`);
    }
    assert.equal(names.includes('space_list'), false);
    assert.equal(names.includes('space_documents'), false);
    const createDefinition = tools.tools.find((tool) => tool.name === 'space_document_create');
    assert.ok(createDefinition);
    assert.equal(Object.hasOwn(createDefinition.inputSchema.properties ?? {}, 'id'), false);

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
    const comment = commentService.createComment({
      docId: created.id,
      quote: 'world',
      body: 'Clarify the ending',
      anchor: { from: 24, to: 29, version: 0 },
    });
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

    const pending = await call(client, 'space_suggestion_list', {
      docId: created.id,
      status: 'pending',
    });
    assert.equal(pending.suggestions.length, 1);
    assert.equal(pending.suggestions[0].id, proposed.suggestion.id);
    assert.equal(pending.suggestions[0].status, 'pending');

    // The user accepts in the UI; the Agent can then observe the decision.
    const service = new SpaceService(home);
    try {
      service.decide({
        docId: created.id,
        suggestionId: proposed.suggestion.id,
        decision: 'accept',
        operationId: 'user-accept-1',
      });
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
    if (close) await close();
    else await client.close().catch(() => {});
    rmSync(home, { recursive: true, force: true });
  }
});

test('space_suggest links a comment and settles it one suggestion at a time', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-mcp-link-'));
  const client = new Client({ name: 'space-link-test', version: '1.0.0' });
  let close: (() => Promise<void>) | undefined;
  try {
    close = await connectMcp(home, client);
    const created = await call(client, 'space_document_create', {
      text: '# Link\n\nOne two',
      operationId: 'link-create',
    });
    const service = new SpaceService(home);
    let comment: ReturnType<SpaceService['createComment']>;
    try {
      comment = service.createComment({
        docId: created.id,
        quote: 'One',
        body: 'Be specific',
        anchor: { from: 8, to: 11, version: 0 },
      });
    } finally {
      service.close();
    }

    const first = await call(client, 'space_suggest', {
      docId: created.reference,
      baseVersion: 0,
      from: 8,
      to: 11,
      expected: 'One',
      replacement: 'First',
      operationId: 'link-suggest-1',
      commentId: comment.id,
    });
    assert.equal(first.comment.commentId, comment.id);
    assert.deepEqual(first.comment.suggestionIds, [first.suggestion.id]);
    assert.equal(first.comment.replay, false);

    // A comment that needs two edits settles through two suggestions.
    const second = await call(client, 'space_suggest', {
      docId: created.reference,
      baseVersion: 0,
      from: 12,
      to: 15,
      expected: 'two',
      replacement: 'Second',
      operationId: 'link-suggest-2',
      commentId: comment.id,
    });
    assert.deepEqual(
      second.comment.suggestionIds,
      [first.suggestion.id, second.suggestion.id].sort((a, b) => a - b),
    );

    // Retrying the same suggestion is a replay, not a duplicate link.
    const replay = await call(client, 'space_suggest', {
      docId: created.reference,
      baseVersion: 0,
      from: 8,
      to: 11,
      expected: 'One',
      replacement: 'First',
      operationId: 'link-suggest-1',
      commentId: comment.id,
    });
    assert.equal(replay.suggestion.id, first.suggestion.id);
    assert.equal(replay.comment.replay, true);
    assert.deepEqual(replay.comment.suggestionIds, second.comment.suggestionIds);

    const check = new SpaceService(home);
    try {
      const [linked] = check.listComments(created.id);
      assert.ok(linked);
      assert.equal(linked.status, 'processed');
      assert.deepEqual(linked.processing.suggestionIds, second.comment.suggestionIds);
    } finally {
      check.close();
    }

    const read = await call(client, 'space_document_read', { id: created.reference });
    assert.equal(read.comments.length, 1);
    assert.equal(read.comments[0].status, 'processed');

    const before = (await call(client, 'space_suggestion_list', { docId: created.id })).suggestions
      .length;
    const missing = await client.callTool({
      name: 'space_suggest',
      arguments: {
        docId: created.reference,
        baseVersion: 0,
        from: 0,
        to: 0,
        expected: '',
        replacement: 'X',
        operationId: 'link-suggest-3',
        commentId: 'comment-that-does-not-exist',
      },
    });
    assert.equal(missing.isError, true);
    assert.equal(payload(missing).error.code, 'COMMENT_NOT_FOUND');
    const after = (await call(client, 'space_suggestion_list', { docId: created.id })).suggestions
      .length;
    assert.equal(after, before);
  } finally {
    if (close) await close();
    else await client.close().catch(() => {});
    rmSync(home, { recursive: true, force: true });
  }
});
