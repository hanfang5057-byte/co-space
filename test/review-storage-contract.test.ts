import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IDBFactory } from 'fake-indexeddb';
import { DatabaseSync } from 'node:sqlite';
import { IndexedDbReviewStorage } from '../packages/storage-indexeddb/index.ts';
import {
  SqliteReviewStorage,
  initializeReviewKernelState,
} from '../packages/storage-sqlite/src/review-storage.ts';
import type { ReviewStorage, ReviewTree } from '../packages/review-core/index.ts';

interface StorageChange {
  documentsChanged?: { id: string; revision: number | null; deleted?: boolean }[];
  treeRevision?: number;
}

const initialState = (): ReviewTree & {
  instructions: Record<string, unknown>;
  storageVersion: 1;
} => ({
  documents: [
    {
      id: 'doc-1',
      title: 'doc-1',
      content: 'source',
      version: 0,
      revision: 0,
      suggestions: [],
      comments: [],
      parentId: null,
      sortOrder: 0,
    },
  ],
  nodes: [
    {
      id: 'document:doc-1',
      kind: 'document' as const,
      documentId: 'doc-1',
      parentId: null,
      sortOrder: 0,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    },
  ],
  treeRevision: 0,
  instructions: {},
  storageVersion: 1,
});

async function verifyStoragePort(
  storage: ReviewStorage,
  changes: StorageChange[],
  initialTreeRevision = 0,
): Promise<void> {
  const seed = await storage.readDocument('doc-1');
  assert.ok(seed);
  assert.equal(seed.content, 'source');
  assert.equal((await storage.listDocuments()).length, 1);
  assert.equal((await storage.readTree()).treeRevision, initialTreeRevision);
  assert.equal(await storage.readInstructions('global'), null);

  const request = { operation: 'append', id: 'doc-1', text: '!' };
  const result = await storage.transactDocument(
    'doc-1',
    0,
    'operation-document',
    request,
    (document) => {
      document.content += '!';
      document.version++;
      return { id: document.id, content: document.content };
    },
  );
  assert.equal(result.content, 'source!');
  assert.equal((await storage.readDocument('doc-1'))?.revision, 1);
  assert.deepEqual(changes.splice(0), [{ documentsChanged: [{ id: 'doc-1', revision: 1 }] }]);
  assert.deepEqual(
    await storage.transactDocument('doc-1', 0, 'operation-document', request, () =>
      assert.fail('replay ran its mutator'),
    ),
    result,
  );
  assert.deepEqual(changes, [], 'an idempotent replay does not publish a second change');
  await assert.rejects(
    Promise.resolve().then(() =>
      storage.transactDocument(
        'doc-1',
        0,
        'operation-document',
        { ...request, text: '?' },
        () => null,
      ),
    ),
    (error) =>
      error !== null &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'OPERATION_ID_CONFLICT',
  );
  await assert.rejects(
    Promise.resolve().then(() =>
      storage.transactDocument('doc-1', 0, 'operation-stale', { operation: 'stale' }, () => null),
    ),
    (error) =>
      error !== null &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'VERSION_CONFLICT',
  );
  const currentDocument = await storage.readDocument('doc-1');
  assert.ok(currentDocument);
  assert.equal(currentDocument.content, 'source!');

  const treeRequest = { operation: 'create-folder', name: 'Folder' };
  const folder = await storage.transactTree(
    initialTreeRevision,
    'operation-tree',
    treeRequest,
    (tree) => {
      tree.nodes.push({
        id: 'folder-1',
        kind: 'folder',
        name: 'Folder',
        parentId: null,
        sortOrder: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      return { id: 'folder-1' };
    },
  );
  assert.equal((await storage.readTree()).treeRevision, initialTreeRevision + 1);
  assert.deepEqual(changes.splice(0), [
    { treeRevision: initialTreeRevision + 1, documentsChanged: [] },
  ]);
  assert.equal(
    (await storage.readTree()).nodes.some((node) => node.id === 'folder-1'),
    true,
  );
  assert.deepEqual(
    await storage.transactTree(initialTreeRevision, 'operation-tree', treeRequest, () =>
      assert.fail('tree replay ran its mutator'),
    ),
    folder,
  );

  const instructionInput = {
    scope: 'global' as const,
    content: 'concise',
    baseVersion: 0,
    operationId: 'operation-instructions',
  };
  const instructionRequest = { operation: 'save-instructions', content: 'concise' };
  const instructions = await storage.transactInstructions(
    instructionInput,
    instructionRequest,
    (currentVersion) => ({ content: 'concise', version: currentVersion + 1 }),
  );
  assert.deepEqual(instructions, { content: 'concise', version: 1 });
  assert.deepEqual(await storage.readInstructions('global'), instructions);
  assert.deepEqual(
    await storage.transactInstructions(instructionInput, instructionRequest, () =>
      assert.fail('instruction replay ran its mutator'),
    ),
    instructions,
  );
}

for (const name of ['SQLite', 'IndexedDB']) {
  test(`${name} implements the shared ReviewKernel storage contract`, async () => {
    let storage: SqliteReviewStorage | IndexedDbReviewStorage;
    let directory: string | undefined;
    const changes: StorageChange[] = [];
    if (name === 'SQLite') {
      directory = mkdtempSync(path.join(os.tmpdir(), 'cospace-storage-port-'));
      storage = new SqliteReviewStorage(path.join(directory, 'review.sqlite'), {
        initialState,
        onCommit: (change) => changes.push(change),
      });
    } else {
      storage = new IndexedDbReviewStorage({
        indexedDB: new IDBFactory(),
        onCommit: (change) => changes.push(change),
      });
      // Seed the IDB adapter through the same public transaction contract.
      await storage.transactTree(0, 'seed-document', { operation: 'seed' }, (tree) => {
        tree.documents.push(...initialState().documents);
        tree.nodes.push(...initialState().nodes);
        return { seeded: true };
      });
    }
    try {
      changes.splice(0);
      await verifyStoragePort(storage, changes, name === 'SQLite' ? 0 : 1);
    } finally {
      if (storage instanceof SqliteReviewStorage) storage.close();
      if (directory) rmSync(directory, { recursive: true, force: true });
    }
  });
}

test('SQLite storage keeps operations durable across reopen and safely replays a legacy create ID', async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'cospace-storage-reopen-'));
  const databasePath = path.join(directory, 'review.sqlite');
  const legacyContent = '# Existing\n\n\n';
  const legacyFingerprint = await import('node:crypto').then(({ createHash }) =>
    createHash('sha256')
      .update(JSON.stringify({ action: 'create', content: legacyContent, parentId: null }))
      .digest('hex'),
  );
  const db = new DatabaseSync(databasePath);
  db.exec(
    'CREATE TABLE review_operations(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,result TEXT NOT NULL); CREATE TABLE collaboration_operations(id TEXT PRIMARY KEY,fingerprint TEXT NOT NULL,result TEXT NOT NULL);',
  );
  db.prepare('INSERT INTO review_operations VALUES(?,?,?)').run(
    'legacy-create',
    legacyFingerprint,
    JSON.stringify({ id: 'doc-existing', version: 0, content: legacyContent }),
  );
  db.close();
  try {
    initializeReviewKernelState(
      databasePath,
      {
        documents: [
          {
            id: 'doc-existing',
            title: 'Existing',
            content: legacyContent,
            version: 0,
            revision: 0,
            suggestions: [],
            comments: [],
            parentId: null,
            sortOrder: 0,
          },
        ],
        nodes: [
          {
            id: 'document:doc-existing',
            kind: 'document',
            documentId: 'doc-existing',
            parentId: null,
            sortOrder: 0,
            createdAt: new Date().toISOString(),
            updatedAt: new Date().toISOString(),
          },
        ],
        treeRevision: 1,
        instructions: {},
        storageVersion: 1,
      },
      [
        {
          id: 'legacy-create',
          fingerprint: legacyFingerprint,
          result: JSON.stringify({ id: 'doc-existing', version: 0, content: legacyContent }),
        },
      ],
    );
    let storage = new SqliteReviewStorage(databasePath);
    const input = { title: 'Existing', operationId: 'legacy-create', content: legacyContent };
    const request = { operation: 'createDocument', input };
    const result = await storage.transactTree<{ id: string }>(1, 'legacy-create', request, () =>
      assert.fail('legacy retry must replay its saved result'),
    );
    assert.equal(result.id, 'doc-existing');
    await storage.transactDocument(
      'doc-existing',
      0,
      'durable-op',
      { operation: 'durable-write' },
      (document) => {
        document.content += 'updated';
        return { saved: true };
      },
    );
    storage.close();
    storage = new SqliteReviewStorage(databasePath);
    const reread = await storage.readDocument('doc-existing');
    assert.ok(reread);
    assert.match(reread.content, /updated$/);
    assert.deepEqual(
      await storage.transactDocument(
        'doc-existing',
        0,
        'durable-op',
        { operation: 'durable-write' },
        () => assert.fail('durable retry must replay'),
      ),
      { saved: true, revision: 1 },
    );
    storage.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
