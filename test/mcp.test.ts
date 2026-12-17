import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { createServices } from './support/node-services.ts';
import { createMcpServer } from '../packages/transport-mcp/server.ts';
import { createToolSpecs } from '../packages/transport-mcp/handlers.ts';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { isCoSpaceId } from '@cospace/id';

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
  const unused = async (): Promise<never> => {
    throw new Error('Unexpected service method');
  };
  const tools = createToolSpecs({
    async createDocument(input) {
      received.create = { ...input };
      return { id: 'doc-generated', version: 0, title: 'Draft', content: input.content ?? '' };
    },
    readDocument: unused,
    readCollaboration: unused,
    getTreeSnapshot: unused,
    listSuggestions: unused,
    async propose(input) {
      received.propose = { ...input };
      return {
        docId: input.docId,
        id: 'suggestion-generated',
        version: 0,
        suggestion: {
          id: 'suggestion-generated',
          status: 'pending',
          baseVersion: input.baseVersion,
          from: input.from,
          to: input.to,
          expected: input.expected,
          replacement: input.replacement,
          order: 1,
        },
      };
    },
    async proposeBatch(input) {
      received.batch = { ...input };
      return {
        docId: input.docId,
        baseVersion: input.baseVersion,
        results: input.suggestions.map((suggestion, index) => ({
          index,
          operationId: suggestion.operationId,
          success: true as const,
          suggestion: {
            id: `suggestion-${index}`,
            status: 'pending' as const,
            baseVersion: input.baseVersion,
            from: suggestion.from,
            to: suggestion.to,
            expected: suggestion.expected,
            replacement: suggestion.replacement,
            order: index + 1,
          },
        })),
      };
    },
  });
  const createTool = tools.get('space_document_create');
  assert.ok(createTool);
  assert.equal(createTool.inputSchema.operationId?.safeParse(undefined).success, true);
  await createTool.execute({ text: '# Draft' });
  assert.equal(isCoSpaceId(stringField(recordField(received, 'create'), 'operationId')), true);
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
        isCoSpaceId(item.operationId),
    ),
  );
  assert.notEqual(
    stringField(suggestions[0] as JsonRecord, 'operationId'),
    stringField(suggestions[1] as JsonRecord, 'operationId'),
  );
});
async function connectMcp(
  home: string,
  client: Client,
): Promise<{
  space: ReturnType<typeof createServices>['space'];
  close(): Promise<void>;
}> {
  const services = createServices(home);
  const server = createMcpServer(services.toolService, {
    documentLinkFor: (id: string) => `dsh-resource://space/${encodeURIComponent(id)}`,
  });
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return {
    space: services.space,
    async close() {
      await client.close().catch(() => {});
      await server.close().catch(() => {});
      services.close();
    },
  };
}

test('the Space MCP server scopes tools to named documents and processes comments', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'space-mcp-'));
  const client = new Client({ name: 'space-test', version: '1.0.0' });
  let close: (() => Promise<void>) | undefined;
  let space: ReturnType<typeof createServices>['space'] | undefined;
  try {
    const connected = await connectMcp(home, client);
    close = connected.close;
    space = connected.space;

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
    assert.equal(isCoSpaceId(created.id), true);
    assert.equal(created.reference, `space:${encodeURIComponent(created.id)}`);
    assert.equal(created.documentLink, `dsh-resource://space/${encodeURIComponent(created.id)}`);
    assert.equal(created.title, 'Agent document');

    // Retrying the operation replays the same daemon-generated document ID.
    const replayed = await call(client, 'space_document_create', {
      text: '# Agent document\n\nHello world',
      operationId: 'agent-create-1',
    });
    assert.equal(replayed.id, created.id);
    assert.ok(space);
    const comment = space.createComment({
      docId: created.id,
      quote: 'world',
      body: 'Clarify the ending',
      anchor: { from: 24, to: 29, version: 0 },
      operationId: 'user-comment-1',
    });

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
    space.decide({
      docId: created.id,
      suggestionId: proposed.suggestion.id,
      decision: 'accept',
      operationId: 'user-accept-1',
    });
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
  let space: ReturnType<typeof createServices>['space'] | undefined;
  try {
    const connected = await connectMcp(home, client);
    close = connected.close;
    space = connected.space;
    const created = await call(client, 'space_document_create', {
      text: '# Link\n\nOne two',
      operationId: 'link-create',
    });
    assert.ok(space);
    const comment = space.createComment({
      docId: created.id,
      quote: 'One',
      body: 'Be specific',
      anchor: { from: 8, to: 11, version: 0 },
      operationId: 'user-comment-2',
    });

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
    const linkedOnce = (await space.readReviewDocument(created.id))?.comments.find(
      (item) => item.id === comment.id,
    );
    assert.equal(linkedOnce?.status, 'processed');
    assert.deepEqual(linkedOnce?.suggestionIds, [first.suggestion.id]);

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
    const linkedTwice = (await space.readReviewDocument(created.id))?.comments.find(
      (item) => item.id === comment.id,
    );
    assert.deepEqual(linkedTwice?.suggestionIds, [first.suggestion.id, second.suggestion.id]);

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
    const linkedAfterReplay = (await space.readReviewDocument(created.id))?.comments.find(
      (item) => item.id === comment.id,
    );
    assert.deepEqual(linkedAfterReplay?.suggestionIds, linkedTwice?.suggestionIds);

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
