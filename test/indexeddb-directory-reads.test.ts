import assert from 'node:assert/strict';
import test from 'node:test';
import { IDBObjectStore } from 'fake-indexeddb';
import { createHarness } from './support/storage.ts';

test('IndexedDB directory commands read only the documents they can change', async (t) => {
  const { harness, dispose } = createHarness('IndexedDB');
  t.after(dispose);
  const { kernel } = harness;
  const revision = async () => (await kernel.readTree()).treeRevision;
  const createDocument = async (name: string, parentId?: string) =>
    kernel.createDocument({
      content: name,
      ...(parentId === undefined ? {} : { parentId }),
      baseTreeRevision: await revision(),
      operationId: `create-${name}`,
    });
  const createFolder = async (name: string) =>
    kernel.createFolder({
      name,
      baseTreeRevision: await revision(),
      operationId: `folder-${name}`,
    });

  const source = await createFolder('Source');
  const destination = await createFolder('Destination');
  const moving = await createDocument('moving', source.id);
  await createDocument('source-a', source.id);
  const destinationA = await createDocument('destination-a', destination.id);
  const destinationB = await createDocument('destination-b', destination.id);
  const root = await createDocument('root');

  const reads: string[] = [];
  const { get, getAll } = IDBObjectStore.prototype;
  t.mock.method(IDBObjectStore.prototype, 'get', function (this: IDBObjectStore, key: IDBValidKey) {
    if (this.name === 'documents') reads.push(`get:${String(key)}`);
    return get.call(this, key);
  });
  t.mock.method(
    IDBObjectStore.prototype,
    'getAll',
    function (this: IDBObjectStore, query?: IDBValidKey | IDBKeyRange | null, count?: number) {
      if (this.name === 'documents') reads.push('getAll');
      return getAll.call(this, query, count);
    },
  );

  const rename = {
    type: 'renameFolder' as const,
    nodeId: source.id,
    name: 'Renamed',
    baseTreeRevision: await revision(),
    operationId: 'rename-folder',
  };
  reads.length = 0;
  await kernel.mutateTree(rename);
  assert.deepEqual(reads, [], 'renaming a folder reads no document bodies');

  const folderMove = {
    type: 'moveNode' as const,
    nodeId: source.id,
    parentId: destination.id,
    baseTreeRevision: await revision(),
    operationId: 'move-folder',
  };
  reads.length = 0;
  await kernel.mutateTree(folderMove);
  assert.deepEqual(reads, [], 'moving a folder reads no document bodies');

  const documentMove = {
    type: 'moveNode' as const,
    nodeId: `document:${moving.id}`,
    parentId: destination.id,
    baseTreeRevision: await revision(),
    operationId: 'move-document',
  };
  reads.length = 0;
  await kernel.mutateTree(documentMove);
  assert.deepEqual(
    reads.toSorted(),
    [moving.id, destinationA.id, destinationB.id].map((id) => `get:${id}`).toSorted(),
    'moving one document reads it and its destination siblings only',
  );

  const deletion = {
    docId: moving.id,
    baseTreeRevision: await revision(),
    operationId: 'delete-document',
  };
  reads.length = 0;
  const deleted = await kernel.deleteDocument(deletion);
  assert.deepEqual(reads, [`get:${moving.id}`], 'deleting one document reads only itself');

  // A replay is decided from the operation row alone.
  reads.length = 0;
  assert.deepEqual(await kernel.deleteDocument(deletion), deleted);
  assert.deepEqual(reads, [], 'a replay reads no document bodies');

  assert.ok(await kernel.readReviewDocument(root.id));
});
