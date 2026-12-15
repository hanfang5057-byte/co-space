import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBObjectStore } from 'fake-indexeddb';
import type { TreeMutationInput } from '../packages/review-core/index.ts';
import { IndexedDbReviewStorage } from '../packages/storage-indexeddb/index.ts';
import { readRawStores } from './support/indexeddb.ts';
import { createHarness } from './support/storage.ts';

test('IndexedDB directory edits write only changed rows and replays write nothing', async (t) => {
  const { harness, dispose } = createHarness('IndexedDB');
  t.after(dispose);
  const { kernel, storage, factory } = harness;
  assert.ok(storage instanceof IndexedDbReviewStorage && factory);
  const legacy = {
    id: 'legacy-root',
    title: 'Legacy root',
    content: 'Legacy body',
    version: 1,
    comments: [],
    suggestions: [],
  };
  await storage.restoreBackupText(
    JSON.stringify({
      format: 'cospace-browser-backup',
      formatVersion: 1,
      databaseVersion: 3,
      stores: { documents: [legacy], folders: [], operations: [], meta: [] },
    }),
  );
  const revision = async () => (await kernel.readTree()).treeRevision;
  const createFolder = async (name: string) =>
    kernel.createFolder({
      name,
      baseTreeRevision: await revision(),
      operationId: `create-${name}`,
    });
  const createDocument = async (name: string, parentId?: string) =>
    kernel.createDocument({
      content: name,
      ...(parentId === undefined ? {} : { parentId }),
      baseTreeRevision: await revision(),
      operationId: `create-${name}`,
    });
  const source = await createFolder('Source');
  const destination = await createFolder('Destination');
  const empty = await createFolder('Empty');
  const moving = await createDocument('moving', source.id);
  const sourceChild = await createDocument('source child', source.id);
  const destinationChild = await createDocument('destination child', destination.id);
  const unrelated = await createDocument('unrelated');

  const writes: string[] = [];
  let failOperationWrite = false;
  const { put, delete: remove, clear } = IDBObjectStore.prototype;
  t.mock.method(
    IDBObjectStore.prototype,
    'put',
    function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      const id = value && typeof value === 'object' && 'id' in value ? String(value.id) : '';
      writes.push(`${this.name}:put:${id}`);
      if (failOperationWrite && this.name === 'operations')
        throw new Error('injected replay row failure');
      return put.call(this, value, key);
    },
  );
  t.mock.method(
    IDBObjectStore.prototype,
    'delete',
    function (this: IDBObjectStore, key: IDBValidKey | IDBKeyRange) {
      writes.push(`${this.name}:delete:${String(key)}`);
      return remove.call(this, key);
    },
  );
  t.mock.method(IDBObjectStore.prototype, 'clear', function (this: IDBObjectStore) {
    writes.push(`${this.name}:clear`);
    return clear.call(this);
  });

  const assertDirectoryWrites = (expected: string[]) => {
    assert.deepEqual(
      writes.filter((write) => /^(documents|folders):/.test(write)).sort(),
      expected.sort(),
    );
  };
  const assertMutation = async (input: TreeMutationInput, expected: string[]) => {
    writes.length = 0;
    const result = await kernel.mutateTree(input);
    assertDirectoryWrites(expected);
    assert.equal(await revision(), input.baseTreeRevision + 1);
    writes.length = 0;
    assert.deepEqual(await kernel.mutateTree(input), result);
    assert.deepEqual(writes, []);
    assert.equal(await revision(), input.baseTreeRevision + 1);
  };

  await assertMutation(
    {
      type: 'renameFolder',
      nodeId: source.id,
      name: 'Renamed',
      baseTreeRevision: await revision(),
      operationId: 'rename',
    },
    [`folders:put:${source.id}`],
  );
  const renamed = (await kernel.readTree()).nodes.find((node) => node.id === source.id);
  assert.ok(renamed?.kind === 'folder');
  assert.equal(renamed.name, 'Renamed');

  const move: TreeMutationInput = {
    type: 'moveNode',
    nodeId: `document:${moving.id}`,
    parentId: destination.id,
    beforeNodeId: `document:${destinationChild.id}`,
    baseTreeRevision: await revision(),
    operationId: 'move-document',
  };
  const before = await harness.snapshot();
  const commits = harness.changes.length;
  failOperationWrite = true;
  await assert.rejects(async () => kernel.mutateTree(move), /injected replay row failure/);
  failOperationWrite = false;
  assertDirectoryWrites([`documents:put:${moving.id}`, `documents:put:${destinationChild.id}`]);
  assert.equal(await harness.snapshot(), before);
  assert.equal(harness.changes.length, commits);
  await assertMutation(move, [
    `documents:put:${moving.id}`,
    `documents:put:${destinationChild.id}`,
  ]);
  await assert.rejects(async () => kernel.mutateTree({ ...move, parentId: null }), {
    code: 'OPERATION_ID_CONFLICT',
  });
  assert.deepEqual(writes, []);
  assert.equal((await harness.storage.readDocument(moving.id))?.parentId, destination.id);
  assert.equal((await harness.storage.readDocument(moving.id))?.sortOrder, 0);
  assert.equal((await harness.storage.readDocument(destinationChild.id))?.sortOrder, 1);

  await assertMutation(
    {
      type: 'moveNode',
      nodeId: source.id,
      parentId: destination.id,
      baseTreeRevision: await revision(),
      operationId: 'move-folder',
    },
    [`folders:put:${source.id}`],
  );
  assert.equal((await harness.storage.readDocument(sourceChild.id))?.parentId, source.id);

  await assertMutation(
    {
      type: 'deleteFolder',
      nodeId: empty.id,
      baseTreeRevision: await revision(),
      operationId: 'delete-folder',
    },
    [`folders:delete:${empty.id}`],
  );
  assert.equal(
    (await kernel.readTree()).nodes.some((node) => node.id === empty.id),
    false,
  );

  const deletion = {
    docId: moving.id,
    baseTreeRevision: await revision(),
    operationId: 'delete-document',
  };
  writes.length = 0;
  const deleted = await kernel.deleteDocument(deletion);
  assertDirectoryWrites([`documents:delete:${moving.id}`]);
  writes.length = 0;
  assert.deepEqual(await kernel.deleteDocument(deletion), deleted);
  assert.deepEqual(writes, []);
  assert.equal(await kernel.readReviewDocument(moving.id), null);
  assert.equal((await kernel.readReviewDocument(unrelated.id))?.content, 'unrelated');
  const rows = await readRawStores(factory);
  assert.deepEqual(
    rows.documents.find((row) => row.id === legacy.id),
    legacy,
  );
});
