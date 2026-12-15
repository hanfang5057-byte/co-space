import test from 'node:test';
import assert from 'node:assert/strict';
import { isCoSpaceId } from '@cospace/id';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { applyTreeCommand } from '../packages/review-core/src/tree.ts';
import { createServices, type KernelSpaceChange } from './support/node-services.ts';

test('folders contain documents, reject cycles and non-empty deletion, and publish tree revisions', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-tree-'));
  const services = createServices(home);
  const { space } = services;
  const events: KernelSpaceChange[] = [];
  const unsubscribe = services.subscribeChanges((event) => events.push(event));
  try {
    const root = space.getTreeSnapshot();
    const folder = space.createFolder({
      name: '规划',
      baseTreeRevision: root.treeRevision,
      operationId: 'create-folder-a',
    });
    assert.equal(isCoSpaceId(folder.id), true);
    const afterFolderCreate = events.length;
    assert.equal(
      space.createFolder({
        name: '规划',
        baseTreeRevision: root.treeRevision,
        operationId: 'create-folder-a',
      }).id,
      folder.id,
    );
    assert.equal(
      events.length,
      afterFolderCreate,
      'an idempotent replay does not publish a duplicate tree change',
    );
    assert.throws(
      () =>
        space.createFolder({
          name: '改名不可重放',
          baseTreeRevision: root.treeRevision,
          operationId: 'create-folder-a',
        }),
      { code: 'OPERATION_ID_CONFLICT' },
    );
    const child = space.createFolder({
      parentId: folder.id,
      name: '2027',
      baseTreeRevision: space.getTreeSnapshot().treeRevision,
      operationId: 'create-folder-b',
    });
    const doc = space.createDocument({
      content: '# 计划',
      operationId: 'create-doc-a',
      parentId: child.id,
      baseTreeRevision: space.getTreeSnapshot().treeRevision,
    });
    assert.equal(
      space.createDocument({
        content: '# 计划',
        operationId: 'create-doc-a',
        parentId: child.id,
        baseTreeRevision: 0,
      }).id,
      doc.id,
    );
    assert.throws(
      () =>
        space.createDocument({
          content: '# 计划',
          operationId: 'create-doc-a',
          parentId: folder.id,
          baseTreeRevision: 0,
        }),
      { code: 'OPERATION_ID_CONFLICT' },
    );
    assert.equal(
      space
        .getTreeSnapshot()
        .nodes.find((node) => node.kind === 'document' && node.documentId === doc.id)?.parentId,
      child.id,
    );
    assert.throws(
      () =>
        space.mutateTree({
          type: 'deleteFolder',
          nodeId: folder.id,
          baseTreeRevision: space.getTreeSnapshot().treeRevision,
          operationId: 'delete-folder-a',
        }),
      { code: 'FOLDER_NOT_EMPTY' },
    );
    assert.throws(
      () =>
        space.mutateTree({
          type: 'moveNode',
          nodeId: folder.id,
          parentId: child.id,
          baseTreeRevision: space.getTreeSnapshot().treeRevision,
          operationId: 'move-folder-cycle',
        }),
      { code: 'INVALID_INPUT' },
    );
    space.mutateTree({
      type: 'moveNode',
      nodeId: child.id,
      parentId: null,
      baseTreeRevision: space.getTreeSnapshot().treeRevision,
      operationId: 'move-child-root',
    });
    assert.equal(
      space.getTreeSnapshot().nodes.find((node) => node.id === child.id)?.parentId,
      null,
    );
    assert.equal(space.getTreeSnapshot().treeRevision, 4);
    assert.throws(
      () =>
        space.createFolder({
          name: '重试文件夹',
          baseTreeRevision: 0,
          operationId: 'create-folder-after-conflict',
        }),
      { code: 'TREE_CONFLICT' },
    );
    const retried = space.createFolder({
      name: '重试文件夹',
      baseTreeRevision: space.getTreeSnapshot().treeRevision,
      operationId: 'create-folder-after-conflict',
    });
    assert.equal(isCoSpaceId(retried.id), true);
    assert.equal(space.getTreeSnapshot().treeRevision, 5);
    const legacyPayload = { action: 'create', id: 'legacy-doc', content: 'old client' };
    const legacy = space.createDocument({ content: 'old client', operationId: 'legacy-create' });
    services.storage.db
      .prepare('UPDATE review_kernel_operations SET fingerprint=?, legacy=1 WHERE id=?')
      .run(
        createHash('sha256')
          .update(JSON.stringify({ ...legacyPayload, id: legacy.id, parentId: null }))
          .digest('hex'),
        'legacy-create',
      );
    assert.equal(
      space.createDocument({
        content: 'old client',
        operationId: 'legacy-create',
        baseTreeRevision: 0,
      }).content,
      'old client',
    );
    assert.ok(events.some((event) => event.type === 'tree.changed'));
    await space.deleteDocument({
      docId: doc.id,
      baseTreeRevision: space.getTreeSnapshot().treeRevision,
      operationId: 'delete-doc-a',
    });
    assert.equal(
      space
        .getTreeSnapshot()
        .nodes.some((node) => node.kind === 'document' && node.documentId === doc.id),
      false,
    );
  } finally {
    unsubscribe();
    services.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('folder names stay addressable as one slash-separated path segment', () => {
  const tree = { nodes: [] };
  for (const name of ['a/b', 'a\\b', '.', '..', 'line\nbreak', '   ']) {
    assert.throws(
      () => applyTreeCommand(tree, { type: 'createFolder', name }),
      { code: 'INVALID_INPUT' },
      `${JSON.stringify(name)} must be rejected`,
    );
  }
  const created = applyTreeCommand(tree, { type: 'createFolder', name: '项目 周报' });
  assert.equal(created.result.name, '项目 周报');
  assert.throws(
    () =>
      applyTreeCommand(
        { nodes: created.nodes },
        { type: 'renameFolder', nodeId: created.result.id, name: 'a/b' },
      ),
    { code: 'INVALID_INPUT' },
  );
});
