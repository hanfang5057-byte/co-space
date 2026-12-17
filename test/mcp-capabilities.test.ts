import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../packages/transport-mcp/server.ts';
import { TOOL_NAMES } from '../packages/agent-contract/src/index.ts';
import { createHarness } from './support/storage.ts';
import { createKernelReviewToolService } from '../packages/transport-mcp/kernel-service.ts';
import { SqliteReviewStorage } from '../packages/storage-sqlite/src/review-storage.ts';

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
    const { harness, dispose } = createHarness('SQLite');
    let server: ReturnType<typeof createMcpServer> | undefined, client: Client | undefined;
    try {
      const kernel = harness.kernel;
      const service = createKernelReviewToolService(kernel);
      client = new Client({ name: 'capabilities-test', version: '1' });
      {
        server = createMcpServer(service, { reviewUrl: 'http://127.0.0.1:1234/' });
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
      const rootTree = await kernel.readTree();
      const project = kernel.createFolder({
        name: '项目',
        baseTreeRevision: rootTree.treeRevision,
        operationId: 'folder-project',
      });
      const projectTree = await kernel.readTree();
      const weekly = kernel.createFolder({
        name: '周报',
        parentId: project.id,
        baseTreeRevision: projectTree.treeRevision,
        operationId: 'folder-weekly',
      });
      const folders = await invoke('space_folder_list', {});
      assert.deepEqual(
        fieldArray(folders, 'items').map((item) => fieldString(record(item), 'path')),
        ['项目', '项目/周报'],
      );
      const nested = await invoke('space_document_create', {
        text: '# 嵌套\n\n正文',
        path: '项目/周报',
        operationId: 'create-nested',
      });
      assert.equal(fieldString(nested, 'path'), '项目/周报');
      assert.equal(fieldString(nested, 'parentId'), weekly.id);
      const rootDocument = await invoke('space_document_create', {
        text: '# 根目录',
        path: '/',
        operationId: 'create-root-path',
      });
      assert.equal(record(rootDocument).path, null);
      assert.equal(
        fieldErrorCode(
          await invoke('space_document_create', {
            text: '# 缺失',
            path: '不存在',
            operationId: 'create-missing-path',
          }),
        ),
        'FOLDER_NOT_FOUND',
      );
      kernel.createFolder({
        name: '项目',
        baseTreeRevision: (await kernel.readTree()).treeRevision,
        operationId: 'folder-duplicate',
      });
      assert.equal(
        fieldErrorCode(
          await invoke('space_document_create', {
            text: '# 歧义',
            path: '项目',
            operationId: 'create-ambiguous-path',
          }),
        ),
        'FOLDER_AMBIGUOUS',
      );
      const from = content.indexOf('hello');
      const range = await invoke('space_document_read', {
        id: docId,
        version: 0,
        from,
        to: from + 5,
      });
      assert.equal(fieldString(range, 'content'), 'hello');
      assert.equal(
        fieldErrorCode(await invoke('space_document_read', { id: docId, from, to: from + 5 })),
        'INVALID_INPUT',
      );
      assert.equal(
        fieldErrorCode(
          await invoke('space_document_read', {
            id: docId,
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
      const comment = kernel.createComment({
        docId: fieldString(created, 'id'),
        quote: 'hello',
        body: 'Clarify',
        anchor: { from, to: from + 5, version: 0 },
        operationId: 'create-comment',
      });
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
      assert.equal(
        (await kernel.readReviewDocument(fieldString(created, 'id')))?.comments[0]?.status,
        'processed',
      );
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
      const suggestionId = fieldString(fieldRecord(recordAt(batchResults, 0), 'suggestion'), 'id');
      const raw = await client!.callTool({
        name: 'space_suggestion_list',
        arguments: { docId, suggestionId },
      });
      assert.equal(
        fieldString(recordAt(fieldArray(record(raw.structuredContent), 'suggestions'), 0), 'id'),
        suggestionId,
      );
      const one = await invoke('space_suggestion_list', { docId, suggestionId });
      assert.equal(fieldString(recordAt(fieldArray(one, 'suggestions'), 0), 'status'), 'pending');
      assert.equal(
        new URL(fieldString(one, 'reviewUrl')).searchParams.get('document'),
        fieldString(created, 'id'),
      );
      kernel.decide({
        docId: fieldString(created, 'id'),
        suggestionId: fieldString(fieldRecord(recordAt(batchResults, 0), 'suggestion'), 'id'),
        decision: 'accept',
        operationId: 'accept',
      });
      assert.equal(
        fieldErrorCode(
          await invoke('space_document_read', { id: docId, version: 0, from, to: from + 5 }),
        ),
        'VERSION_CONFLICT',
      );
      assert.equal(
        fieldString(
          recordAt(
            fieldArray(
              await invoke('space_suggestion_list', { docId, suggestionId }),
              'suggestions',
            ),
            0,
          ),
          'status',
        ),
        'accepted',
      );
    } finally {
      await client?.close();
      await server?.close();
      harness.close();
      dispose();
    }
  });
}

test('comment link failure rolls back the suggestion and a retry commits both', async () => {
  const { harness, dispose } = createHarness('SQLite');
  const storage = harness.storage;
  assert.ok(storage instanceof SqliteReviewStorage);
  const kernel = harness.kernel;
  const service = createKernelReviewToolService(kernel);
  const document = harness.kernel.createDocument({ content: '# Hello', operationId: 'create' });
  const comment = harness.kernel.createComment({
    docId: document.id,
    quote: 'Hello',
    body: 'Change',
    anchor: { from: 2, to: 7, version: 0 },
    operationId: 'create-comment',
  });
  // Fail the first write inside SQLite so the transaction must roll back the
  // document update and the recorded operation together.
  storage.db.exec(
    "CREATE TEMP TRIGGER reject_document_update BEFORE UPDATE OF payload ON review_kernel_documents BEGIN SELECT RAISE(ABORT, 'simulated transaction failure'); END;",
  );
  const server = createMcpServer(service);
  const client = new Client({ name: 'failure-test', version: '1' });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(a), client.connect(b)]);
    const args = {
      docId: document.id,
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
    assert.equal((await kernel.listSuggestions(document.id))?.suggestions.length, 0);
    assert.equal((await kernel.readReviewDocument(document.id))?.comments[0]?.status, 'pending');
    storage.db.exec('DROP TRIGGER reject_document_update');
    const replay = await invoke();
    assert.equal(replay.isError, undefined);
    const committed = parseResult(replay);
    const committedSuggestion = fieldRecord(committed, 'suggestion');
    const committedSuggestionId = fieldString(committedSuggestion, 'id');
    assert.ok(committedSuggestionId);
    assert.equal((await kernel.readReviewDocument(document.id))?.comments[0]?.status, 'processed');
    assert.deepEqual((await kernel.readReviewDocument(document.id))?.comments[0]?.suggestionIds, [
      committedSuggestionId,
    ]);
    assert.equal((await kernel.listSuggestions(document.id))?.suggestions.length, 1);
  } finally {
    await client.close();
    await server.close();
    harness.close();
    dispose();
  }
});
