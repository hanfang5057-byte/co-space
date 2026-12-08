import test from 'node:test';
import assert from 'node:assert/strict';
import { isCoSpaceId } from '@cospace/id';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { SpaceService } from '../packages/storage-sqlite/src/space-service.ts';
import { applyTreeCommand } from '../packages/review-core/src/tree.ts';
type SpaceChangeEvent = Parameters<Parameters<SpaceService['subscribeChanges']>[0]>[0];

test('folders contain documents, reject cycles and non-empty deletion, and publish tree revisions', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-tree-'));
  const space = new SpaceService(home);
  const events: SpaceChangeEvent[] = [];
  space.subscribeChanges((event) => events.push(event));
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
      baseTreeRevision: folder.treeRevision,
      operationId: 'create-folder-b',
    });
    const doc = space.createDocument({
      id: 'doc-a',
      content: '# 计划',
      operationId: 'create-doc-a',
      parentId: child.id,
      baseTreeRevision: child.treeRevision,
    });
    assert.equal(
      space.createDocument({
        id: 'doc-a',
        content: '# 计划',
        operationId: 'create-doc-a',
        parentId: child.id,
        baseTreeRevision: 0,
      }).id,
      'doc-a',
    );
    assert.throws(
      () =>
        space.createDocument({
          id: 'doc-a',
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
        space.deleteFolder({
          type: 'deleteFolder',
          nodeId: folder.id,
          baseTreeRevision: space.getTreeSnapshot().treeRevision,
          operationId: 'delete-folder-a',
        }),
      { code: 'FOLDER_NOT_EMPTY' },
    );
    assert.throws(
      () =>
        space.moveNode({
          type: 'moveNode',
          nodeId: folder.id,
          parentId: child.id,
          baseTreeRevision: space.getTreeSnapshot().treeRevision,
          operationId: 'move-folder-cycle',
        }),
      { code: 'INVALID_INPUT' },
    );
    const moved = space.moveNode({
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
    assert.equal(moved.treeRevision, 4);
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
      baseTreeRevision: moved.treeRevision,
      operationId: 'create-folder-after-conflict',
    });
    assert.equal(isCoSpaceId(retried.id), true);
    assert.equal(retried.treeRevision, 5);
    const legacyPayload = { action: 'create', id: 'legacy-doc', content: 'old client' };
    space.createDocument({ id: 'legacy-doc', content: 'old client', operationId: 'legacy-create' });
    space.repository.store.db
      .prepare('UPDATE review_operations SET fingerprint=? WHERE id=?')
      .run(
        createHash('sha256').update(JSON.stringify(legacyPayload)).digest('hex'),
        'legacy-create',
      );
    assert.equal(
      space.createDocument({
        id: 'legacy-doc',
        content: 'old client',
        operationId: 'legacy-create',
        baseTreeRevision: 0,
      }).content,
      'old client',
    );
    assert.ok(events.some((event) => event.type === 'tree.changed'));
    space.deleteDocument('doc-a');
    assert.equal(
      space
        .getTreeSnapshot()
        .nodes.some((node) => node.kind === 'document' && node.documentId === 'doc-a'),
      false,
    );
  } finally {
    space.close();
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
