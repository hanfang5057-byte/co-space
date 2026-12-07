import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../packages/transport-mcp/server.ts';
import { SpaceService } from '../packages/storage-sqlite/src/space-service.ts';
import { CollaborationStore } from '../packages/storage-sqlite/src/collaboration-store.ts';
import { TOOL_NAMES } from '../packages/agent-contract/src/index.ts';

function parseResult(result: unknown): Record<string, unknown> {
  assert.ok(
    typeof result === 'object' &&
      result !== null &&
      'content' in result &&
      Array.isArray(result.content),
  );
  const block = result.content.find(
    (item: unknown): item is { type: 'text'; text: string } =>
      typeof item === 'object' &&
      item !== null &&
      'type' in item &&
      item.type === 'text' &&
      'text' in item &&
      typeof item.text === 'string',
  );
  assert.ok(block);
  const parsed: unknown = JSON.parse(block.text);
  assert.ok(typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed));
  return Object.fromEntries(Object.entries(parsed));
}

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new TypeError('Expected an object result');
  }
  return Object.fromEntries(Object.entries(value));
}

function fieldString(value: Record<string, unknown>, key: string): string {
  const result = value[key];
  if (typeof result !== 'string') throw new TypeError(`Expected ${key} to be a string`);
  return result;
}

function fieldNumber(value: Record<string, unknown>, key: string): number {
  const result = value[key];
  if (typeof result !== 'number') throw new TypeError(`Expected ${key} to be a number`);
  return result;
}

function fieldRecord(value: Record<string, unknown>, key: string): Record<string, unknown> {
  return record(value[key]);
}

function fieldArray(value: Record<string, unknown>, key: string): unknown[] {
  const result = value[key];
  if (!Array.isArray(result)) throw new TypeError(`Expected ${key} to be an array`);
  return result;
}

function recordAt(values: unknown[], index: number): Record<string, unknown> {
  return record(values[index]);
}

function fieldErrorCode(value: Record<string, unknown>): string {
  return fieldString(fieldRecord(value, 'error'), 'code');
}

for (const target of ['direct']) {
  test(`${target}: scoped reading, batch replay, and feedback`, async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-capabilities-'));
    let service: SpaceService | undefined,
      collaboration: CollaborationStore | undefined,
      server: ReturnType<typeof createMcpServer> | undefined,
      client: Client | undefined;
    try {
      const home = path.join(root, 'data');
      if (target === 'direct') {
        service = new SpaceService(home);
        collaboration = new CollaborationStore(home);
      }
      client = new Client({ name: 'capabilities-test', version: '1' });
      {
        server = createMcpServer(service!, collaboration, { reviewUrl: 'http://127.0.0.1:1234/' });
        const [a, b] = InMemoryTransport.createLinkedPair();
        await Promise.all([server.connect(a), client.connect(b)]);
      }
      assert.deepEqual(
        (await client.listTools()).tools.map((tool) => tool.name).sort(),
        [...TOOL_NAMES].sort(),
      );
      const invoke = async (name: string, args: Record<string, unknown>) => {
        const result = await client!.callTool({ name, arguments: args });
        return Object.assign(parseResult(result), { isError: !!result.isError });
      };
      const content = '# 一\n😀 hello hello\n```\n# no\n```\n## 二\nworld\n';
      const created = await invoke('space_document_create', {
        text: content,
        operationId: 'create',
      });
      const docId = fieldString(created, 'reference');
      const outline = await invoke('space_document_outline', { docId, limit: 1 });
      assert.equal(fieldString(recordAt(fieldArray(outline, 'items'), 0), 'title'), '一');
      assert.equal(fieldNumber(recordAt(fieldArray(outline, 'items'), 0), 'to'), content.length);
      const second = await invoke('space_document_outline', {
        docId,
        limit: 1,
        cursor: fieldString(outline, 'nextCursor'),
      });
      assert.equal(fieldString(recordAt(fieldArray(second, 'items'), 0), 'title'), '二');
      assert.equal(fieldArray(second, 'items').length, 1);
      const from = content.indexOf('hello');
      const range = await invoke('space_document_read_range', {
        docId,
        version: 0,
        from,
        to: from + 5,
      });
      assert.equal(fieldString(range, 'content'), 'hello');
      assert.equal(
        fieldErrorCode(
          await invoke('space_document_read_range', {
            docId,
            version: 0,
            from: content.indexOf('😀') + 1,
            to: from,
          }),
        ),
        'INVALID_RANGE',
      );
      const found = await invoke('space_document_find', {
        docId,
        version: 0,
        query: 'hello',
        limit: 1,
      });
      assert.equal(fieldNumber(recordAt(fieldArray(found, 'items'), 0), 'from'), from);
      const nextCursor = fieldString(found, 'nextCursor');
      assert.ok(nextCursor);
      assert.equal(
        fieldErrorCode(
          await invoke('space_document_find', {
            docId,
            version: 0,
            query: 'world',
            cursor: nextCursor,
          }),
        ),
        'INVALID_CURSOR',
      );
      const userService = new SpaceService(home);
      const comment = userService.createComment({
        docId: fieldString(created, 'id'),
        quote: 'hello',
        body: 'Clarify',
        anchor: { from, to: from + 5, version: 0 },
      });
      userService.close();
      const comments = await invoke('space_comment_list', { docId, commentIds: [comment.id] });
      assert.equal(fieldString(recordAt(fieldArray(comments, 'items'), 0), 'id'), comment.id);
      const overlapping = {
        docId,
        baseVersion: 0,
        commentId: comment.id,
        suggestions: [
          { operationId: 'first', from, to: from + 5, expected: 'hello', replacement: 'hi' },
          { operationId: 'overlap', from, to: from + 5, expected: 'hello', replacement: 'other' },
          {
            operationId: 'second',
            from: content.indexOf('world'),
            to: content.indexOf('world') + 5,
            expected: 'world',
            replacement: 'space',
          },
        ],
      };
      const failedBatch = await client!.callTool({
        name: 'space_suggest_batch',
        arguments: overlapping,
      });
      assert.equal(failedBatch.isError, true);
      assert.equal(fieldErrorCode(parseResult(failedBatch)), 'OVERLAPPING_SUGGESTION');
      assert.equal(
        fieldArray(await invoke('space_suggestion_list', { docId }), 'suggestions').length,
        0,
      );
      assert.equal(
        fieldString(
          recordAt(fieldArray(await invoke('space_document_read', { id: docId }), 'comments'), 0),
          'status',
        ),
        'pending',
      );
      const input = {
        ...overlapping,
        suggestions: [overlapping.suggestions[0], overlapping.suggestions[2]],
      };
      const batch = await invoke('space_suggest_batch', input);
      assert.deepEqual(
        fieldArray(batch, 'results').map((item) => {
          const success = record(item).success;
          if (typeof success !== 'boolean') throw new TypeError('Expected a boolean success flag');
          return success;
        }),
        [true, true],
      );
      assert.equal(fieldString(fieldRecord(batch, 'comment'), 'status'), 'processed');
      const replay = await invoke('space_suggest_batch', input);
      const batchResults = fieldArray(batch, 'results');
      const replayResults = fieldArray(replay, 'results');
      assert.equal(
        fieldString(fieldRecord(recordAt(replayResults, 0), 'suggestion'), 'id'),
        fieldString(fieldRecord(recordAt(batchResults, 0), 'suggestion'), 'id'),
      );
      assert.equal(
        fieldString(fieldRecord(recordAt(replayResults, 1), 'suggestion'), 'id'),
        fieldString(fieldRecord(recordAt(batchResults, 1), 'suggestion'), 'id'),
      );
      const changed = structuredClone(input);
      changed.suggestions[0]!.replacement = 'changed';
      const conflict = await client!.callTool({ name: 'space_suggest_batch', arguments: changed });
      assert.equal(conflict.isError, true);
      assert.equal(fieldErrorCode(parseResult(conflict)), 'OPERATION_ID_CONFLICT');
      const invalidBatch = {
        ...input,
        suggestions: input.suggestions.map((suggestion) => ({
          ...suggestion,
          commentId: comment.id,
        })),
      };
      assert.equal(
        (await client!.callTool({ name: 'space_suggest_batch', arguments: invalidBatch })).isError,
        true,
      );
      const raw = await client!.callTool({
        name: 'space_suggestion_get',
        arguments: {
          docId,
          suggestionId: fieldString(fieldRecord(recordAt(batchResults, 0), 'suggestion'), 'id'),
        },
      });
      assert.equal(
        fieldString(fieldRecord(record(raw.structuredContent), 'suggestion'), 'id'),
        fieldString(fieldRecord(recordAt(batchResults, 0), 'suggestion'), 'id'),
      );
      const one = await invoke('space_suggestion_get', {
        docId,
        suggestionId: fieldString(fieldRecord(recordAt(batchResults, 0), 'suggestion'), 'id'),
      });
      assert.equal(fieldString(fieldRecord(one, 'suggestion'), 'status'), 'pending');
      assert.equal(
        new URL(fieldString(one, 'reviewUrl')).searchParams.get('document'),
        fieldString(created, 'id'),
      );
      const human = new SpaceService(home);
      human.decide({
        docId: fieldString(created, 'id'),
        suggestionId: fieldString(fieldRecord(recordAt(batchResults, 0), 'suggestion'), 'id'),
        decision: 'accept',
        operationId: 'accept',
      });
      human.close();
      assert.equal(
        fieldErrorCode(
          await invoke('space_document_read_range', { docId, version: 0, from, to: from + 5 }),
        ),
        'VERSION_CONFLICT',
      );
      assert.equal(
        fieldString(
          fieldRecord(
            await invoke('space_suggestion_get', {
              docId,
              suggestionId: fieldString(fieldRecord(recordAt(batchResults, 0), 'suggestion'), 'id'),
            }),
            'suggestion',
          ),
          'status',
        ),
        'accepted',
      );
    } finally {
      await client?.close();
      await server?.close();
      if (target === 'direct') {
        service?.close();
        collaboration?.close();
      }
      await rm(root, { recursive: true, force: true });
    }
  });
}

test('comment link failure rolls back the suggestion and a retry commits both', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-link-failure-'));
  const service = new SpaceService(root);
  const actualComplete = service.repository.comments.completeProcessingInTransaction.bind(
    service.repository.comments,
  );
  let failOnce = true;
  service.repository.comments.completeProcessingInTransaction = (input) => {
    if (failOnce) {
      failOnce = false;
      throw new Error('simulated transaction failure');
    }
    return actualComplete(input);
  };
  const document = service.createDocument({ id: 'd', content: '# Hello', operationId: 'create' });
  const comment = service.createComment({
    docId: document.id,
    quote: 'Hello',
    body: 'Change',
    anchor: { from: 2, to: 7, version: 0 },
  });
  const server = createMcpServer(service);
  const client = new Client({ name: 'failure-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(a), client.connect(b)]);
    const args = {
      docId: 'd',
      baseVersion: 0,
      from: 2,
      to: 7,
      expected: 'Hello',
      replacement: 'Hi',
      commentId: comment.id,
      operationId: 'suggest',
    };
    const invoke = async () => client!.callTool({ name: 'space_suggest', arguments: args });
    const first = await invoke();
    assert.equal(first.isError, true);
    assert.equal(service.listSuggestions('d').suggestions.length, 0);
    assert.equal(service.listComments('d')[0]!.status, 'pending');
    const replay = await invoke();
    assert.equal(replay.isError, undefined);
    const committed = parseResult(replay);
    const committedSuggestion = fieldRecord(committed, 'suggestion');
    const committedComment = fieldRecord(committed, 'comment');
    const committedSuggestionId = fieldString(committedSuggestion, 'id');
    assert.ok(committedSuggestionId);
    assert.equal(fieldString(committedComment, 'status'), 'processed');
    assert.deepEqual(committedComment.suggestionIds, [committedSuggestionId]);
    assert.equal(service.listSuggestions('d').suggestions.length, 1);
  } finally {
    await client.close();
    await server.close();
    service.close();
    await rm(root, { recursive: true, force: true });
  }
});
