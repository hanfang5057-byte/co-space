import assert from 'node:assert/strict';
import test from 'node:test';
import { SqliteReviewStorage } from '../packages/storage-sqlite/src/review-storage.ts';
import { createHarness } from './support/storage.ts';

test('SQLite directory commands read only the documents they can change', async (t) => {
  const { harness, dispose } = createHarness('SQLite');
  t.after(() => {
    harness.close();
    dispose();
  });
  const { kernel } = harness;
  const storage = harness.storage;
  assert.ok(storage instanceof SqliteReviewStorage);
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
  await createDocument('root');

  let documentReads = 0;
  const original = storage.db.prepare.bind(storage.db);
  (storage.db as unknown as { prepare: typeof original }).prepare = (sql: string) => {
    const statement = original(sql);
    if (!sql.startsWith('SELECT id,position,payload FROM review_kernel_documents WHERE id=?'))
      return statement;
    return new Proxy(statement, {
      get(target, property, receiver) {
        if (property === 'get' || property === 'all') {
          return (...args: unknown[]) => {
            documentReads += 1;
            return Reflect.apply(
              Reflect.get(target, property) as (...values: unknown[]) => unknown,
              target,
              args,
            );
          };
        }
        return Reflect.get(target, property, receiver);
      },
    });
  };

  const rename = {
    type: 'renameFolder' as const,
    nodeId: source.id,
    name: 'Renamed',
    baseTreeRevision: await revision(),
    operationId: 'rename-folder',
  };
  documentReads = 0;
  await kernel.mutateTree(rename);
  assert.equal(documentReads, 0, 'renaming a folder reads no document payloads');

  documentReads = 0;
  await kernel.mutateTree({
    type: 'moveNode',
    nodeId: source.id,
    parentId: destination.id,
    baseTreeRevision: await revision(),
    operationId: 'move-folder',
  });
  assert.equal(documentReads, 0, 'moving a folder reads no document payloads');

  documentReads = 0;
  await kernel.mutateTree({
    type: 'moveNode',
    nodeId: `document:${moving.id}`,
    parentId: destination.id,
    baseTreeRevision: await revision(),
    operationId: 'move-document',
  });
  assert.equal(documentReads, 3, 'moving one document reads it and its destination siblings');

  const deletion = {
    docId: moving.id,
    baseTreeRevision: await revision(),
    operationId: 'delete-document',
  };
  documentReads = 0;
  const deleted = await kernel.deleteDocument(deletion);
  assert.equal(documentReads, 1, 'deleting one document reads only itself');

  documentReads = 0;
  assert.deepEqual(await kernel.deleteDocument(deletion), deleted);
  assert.equal(documentReads, 0, 'a replay reads no document payloads');

  assert.ok(await kernel.readReviewDocument(destinationA.id));
  assert.ok(await kernel.readReviewDocument(destinationB.id));
});
