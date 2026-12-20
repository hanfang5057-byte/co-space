import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createDshLocalSpace } from '../adapters/dsh/server/local-space.ts';
import { createToolSpecs } from '../packages/transport-mcp/handlers.ts';
import { createMcpServer } from '../packages/transport-mcp/server.ts';

function toolPayload(result: unknown): Record<string, unknown> {
  assert.ok(typeof result === 'object' && result !== null && 'content' in result);
  const content = (result as { content?: unknown }).content;
  assert.ok(Array.isArray(content));
  const block = content.find(
    (item): item is { type: string; text: string } =>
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

/**
 * The tool handler resolves `path`/`parentId` to a fresh tree revision on every
 * call. Replaying a lost create must still return the original document, so the
 * revision stays out of the operation fingerprint while the transaction keeps
 * guarding a brand-new operation.
 */
test('a folder-scoped document create replays after the tree revision advances', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-tree-replay-'));
  const runtime = createDshLocalSpace({ home: path.join(root, 'profile') });
  try {
    const { kernel, toolService } = await runtime.ensure();
    const tree = await kernel.readTree();
    const folder = await kernel.createFolder({
      name: '项目',
      baseTreeRevision: tree.treeRevision,
      operationId: 'create-project-folder',
    });
    const create = createToolSpecs(toolService).get('space_document_create');
    assert.ok(create, 'space_document_create is registered');
    const listFolders = createToolSpecs(toolService).get('space_folder_list');
    assert.ok(listFolders, 'space_folder_list is registered');
    const paths = (await listFolders.execute({})) as {
      items: Array<{ id: string; path: string }>;
    };
    assert.deepEqual(paths.items, [{ id: folder.id, path: '项目' }]);

    const created: Array<{ id: string }> = [];
    for (const args of [
      { text: '# 周报', path: '项目', operationId: 'create-by-path' },
      { text: '# 月报', parentId: folder.id, operationId: 'create-by-parent' },
    ]) {
      const first = (await create.execute(args)) as { id: string };
      const replay = (await create.execute(args)) as { id: string };
      assert.equal(replay.id, first.id);
      created.push(first);
    }
    assert.equal((await kernel.listDocuments()).length, 2);

    // The same proxy feeds the other tools; a full read must resolve its
    // preference read instructions rather than fail with METHOD_NOT_FOUND.
    const read = createToolSpecs(toolService).get('space_document_read');
    assert.ok(read, 'space_document_read is registered');
    const document = (await read.execute({ id: created[0]!.id })) as {
      docId: string;
      content: string;
    };
    assert.equal(document.content, '# 周报');
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('an MCP create whose response was lost replays once and conflicts on a different payload', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-mcp-lost-response-'));
  const runtime = createDshLocalSpace({ home: path.join(root, 'profile') });
  try {
    const { kernel, toolService } = await runtime.ensure();
    const args = {
      text: '# Committed before response loss\n\nBody',
      operationId: 'mcp-lost-response',
    };
    const server = createMcpServer(toolService);
    const client = new Client({ name: 'lost-response-test', version: '1' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const deliver = clientTransport.onmessage;
    let dropResponse = true;
    let droppedResponse = false;
    clientTransport.onmessage = (message, extra) => {
      if (
        dropResponse &&
        typeof message === 'object' &&
        message !== null &&
        ('result' in message || 'error' in message)
      ) {
        dropResponse = false;
        droppedResponse = true;
        return;
      }
      deliver?.call(clientTransport, message, extra);
    };
    try {
      const started = Date.now();
      await assert.rejects(
        client.callTool({ name: 'space_document_create', arguments: args }, undefined, {
          timeout: 100,
        }),
      );
      const elapsed = Date.now() - started;
      assert.equal(droppedResponse, true, 'the first MCP response was not dropped');
      assert.ok(elapsed >= 80 && elapsed < 2_000, `MCP lost response took ${elapsed}ms`);
      const committed = (await kernel.listDocuments()) as { id: string }[];
      assert.equal(committed.length, 1, 'the dropped write was not committed before retry');
      const committedId = committed[0]!.id;
      assert.equal((await kernel.readReviewDocument(committedId))?.content, args.text);

      const replay = toolPayload(
        await client.callTool({ name: 'space_document_create', arguments: args }),
      );
      assert.equal(replay.id, committedId);
      const repeated = toolPayload(
        await client.callTool({ name: 'space_document_create', arguments: args }),
      );
      assert.equal(repeated.id, committedId);
      assert.equal((await kernel.listDocuments()).length, 1);
      const conflict = await client.callTool({
        name: 'space_document_create',
        arguments: { ...args, text: '# Different payload\n' },
      });
      assert.equal(conflict.isError, true);
      const failure = toolPayload(conflict);
      assert.equal((failure.error as { code?: unknown })?.code, 'OPERATION_ID_CONFLICT');
      assert.equal((await kernel.listDocuments()).length, 1);
      assert.equal((await kernel.readReviewDocument(committedId))?.content, args.text);
    } finally {
      await client.close();
      await server.close();
    }
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});

test('a tree mutation replay keeps its result after the revision advances', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-tree-mutation-replay-'));
  const runtime = createDshLocalSpace({ home: path.join(root, 'profile') });
  try {
    const { kernel } = await runtime.ensure();
    const tree = await kernel.readTree();
    const folder = await kernel.createFolder({
      name: '归档',
      baseTreeRevision: tree.treeRevision,
      operationId: 'create-archive-folder',
    });
    const renamed = await kernel.mutateTree({
      type: 'renameFolder',
      nodeId: folder.id,
      name: '归档 2026',
      baseTreeRevision: (await kernel.readTree()).treeRevision,
      operationId: 'rename-archive-folder',
    });
    const replay = await kernel.mutateTree({
      type: 'renameFolder',
      nodeId: folder.id,
      name: '归档 2026',
      baseTreeRevision: (await kernel.readTree()).treeRevision,
      operationId: 'rename-archive-folder',
    });
    assert.deepEqual(replay, renamed);
    const node = (await kernel.readTree()).nodes.find((item) => item.id === folder.id);
    assert.equal(node?.kind, 'folder');
    if (node?.kind === 'folder') assert.equal(node.name, '归档 2026');
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});
