import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createDshLocalSpace } from '../adapters/dsh/server/local-space.ts';
import { createToolSpecs } from '../packages/transport-mcp/handlers.ts';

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
    const tree = await runtime.kernel.readTree();
    const folder = await runtime.kernel.createFolder({
      name: '项目',
      baseTreeRevision: tree.treeRevision,
      operationId: 'create-project-folder',
    });
    const create = createToolSpecs(runtime.kernel, null).get('space_document_create');
    assert.ok(create, 'space_document_create is registered');
    const listFolders = createToolSpecs(runtime.kernel, null).get('space_folder_list');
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
    assert.equal((await runtime.kernel.listDocuments()).length, 2);

    // The same proxy feeds the other tools; a full read must resolve its
    // preference read instructions rather than fail with METHOD_NOT_FOUND.
    const read = createToolSpecs(runtime.kernel, null).get('space_document_read');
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

test('a tree mutation replay keeps its result after the revision advances', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-tree-mutation-replay-'));
  const runtime = createDshLocalSpace({ home: path.join(root, 'profile') });
  try {
    const tree = await runtime.kernel.readTree();
    const folder = await runtime.kernel.createFolder({
      name: '归档',
      baseTreeRevision: tree.treeRevision,
      operationId: 'create-archive-folder',
    });
    const renamed = await runtime.kernel.mutateTree({
      type: 'renameFolder',
      nodeId: folder.id,
      name: '归档 2026',
      baseTreeRevision: (await runtime.kernel.readTree()).treeRevision,
      operationId: 'rename-archive-folder',
    });
    const replay = await runtime.kernel.mutateTree({
      type: 'renameFolder',
      nodeId: folder.id,
      name: '归档 2026',
      baseTreeRevision: (await runtime.kernel.readTree()).treeRevision,
      operationId: 'rename-archive-folder',
    });
    assert.deepEqual(replay, renamed);
    const node = (await runtime.kernel.readTree()).nodes.find((item) => item.id === folder.id);
    assert.equal(node?.kind, 'folder');
    if (node?.kind === 'folder') assert.equal(node.name, '归档 2026');
  } finally {
    await runtime.close();
    await rm(root, { recursive: true, force: true });
  }
});
