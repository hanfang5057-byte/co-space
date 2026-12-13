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
import { seedUnreadableDocument, withBackends } from './support/storage.ts';
import type { StorageHarness } from './support/storage.ts';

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

/** Create one document and return it, always at the current tree revision. */
async function createDocument(
  harness: StorageHarness,
  operationId: string,
  content = 'hello world',
): Promise<{ id: string; revision?: number }> {
  const tree = await harness.kernel.readTree();
  return harness.kernel.createDocument({
    content,
    baseTreeRevision: tree.treeRevision,
    operationId,
  });
}

withBackends('directory writes refuse to drop an unreadable stored row', async (harness) => {
  const created = await createDocument(harness, 'op-create-broken');
  const tree = await harness.kernel.readTree();
  await seedUnreadableDocument(harness);
  const before = await harness.snapshot();
  const changesBefore = harness.changes.length;
  await assert.rejects(
    async () =>
      harness.kernel.createDocument({
        content: 'second',
        baseTreeRevision: tree.treeRevision,
        operationId: 'op-second',
      }),
    (error: { code?: string; details?: { documents?: number } }) => {
      assert.equal(error.code, 'UNSUPPORTED_SCHEMA');
      if (harness.name === 'IndexedDB') assert.equal(error.details?.documents, 1);
      return true;
    },
  );
  await assert.rejects(
    async () =>
      harness.kernel.deleteDocument({
        docId: created.id,
        baseTreeRevision: tree.treeRevision,
        operationId: 'op-delete-broken',
      }),
    { code: 'UNSUPPORTED_SCHEMA' },
  );
  assert.equal(await harness.snapshot(), before);
  assert.equal(harness.changes.length, changesBefore);
});

withBackends('deleting a document removes its document-scoped instructions', async (harness) => {
  const document = await createDocument(harness, 'op-doc-with-instructions');
  const other = await createDocument(harness, 'op-other-document');
  await harness.kernel.saveInstructions({
    scope: 'document',
    docId: document.id,
    content: 'document rule',
    baseVersion: 0,
    operationId: 'op-instructions-document',
  });
  await harness.kernel.saveInstructions({
    scope: 'document',
    docId: other.id,
    content: 'other rule',
    baseVersion: 0,
    operationId: 'op-instructions-other',
  });
  await harness.kernel.saveInstructions({
    scope: 'global',
    content: 'global rule',
    baseVersion: 0,
    operationId: 'op-instructions-global',
  });
  const tree = await harness.kernel.readTree();
  await harness.kernel.deleteDocument({
    docId: document.id,
    baseTreeRevision: tree.treeRevision,
    operationId: 'op-delete-with-instructions',
  });
  assert.equal(await harness.kernel.readInstructions('document', document.id), null);
  assert.equal(
    ((await harness.kernel.readInstructions('document', other.id)) as { content: string }).content,
    'other rule',
  );
  assert.equal(
    ((await harness.kernel.readInstructions('global')) as { content: string }).content,
    'global rule',
  );
});

withBackends('saving document instructions for a missing document is rejected', async (harness) => {
  await assert.rejects(
    async () =>
      harness.kernel.saveInstructions({
        scope: 'document',
        docId: 'missing-document',
        content: 'rule',
        baseVersion: 0,
        operationId: 'op-missing-instructions',
      }),
    { code: 'DOCUMENT_NOT_FOUND' },
  );
});

withBackends('a pruned operation reports expiry instead of running again', async (harness) => {
  const document = await createDocument(harness, 'op-replay-instructions');
  await harness.kernel.saveInstructions({
    scope: 'document',
    docId: document.id,
    content: 'rule',
    baseVersion: 0,
    operationId: 'op-instructions-replay',
  });
  const tree = await harness.kernel.readTree();
  await harness.kernel.deleteDocument({
    docId: document.id,
    baseTreeRevision: tree.treeRevision,
    operationId: 'op-delete-replay',
  });
  // Deleting the document prunes its retained payload; the ID stays recorded so
  // the retry cannot be mistaken for a fresh write.
  await assert.rejects(
    async () =>
      harness.kernel.saveInstructions({
        scope: 'document',
        docId: document.id,
        content: 'rule',
        baseVersion: 0,
        operationId: 'op-instructions-replay',
      }),
    { code: 'OPERATION_EXPIRED' },
  );
  await assert.rejects(
    async () =>
      harness.kernel.createDocument({
        content: 'hello world',
        baseTreeRevision: (await harness.kernel.readTree()).treeRevision,
        operationId: 'op-replay-instructions',
      }),
    { code: 'OPERATION_EXPIRED' },
  );
});

withBackends('an omitted tree revision is not a precondition', async (harness) => {
  await createDocument(harness, 'op-revision-base');
  const result = await harness.storage.transactTree(
    undefined,
    'op-revision-omitted',
    { operation: 'create-folder' },
    (tree) => {
      tree.nodes.push({
        id: 'folder-omitted',
        kind: 'folder',
        name: 'Folder',
        parentId: null,
        sortOrder: 1,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      return { id: 'folder-omitted' };
    },
  );
  assert.deepEqual(result as unknown, { id: 'folder-omitted', treeRevision: 2 });
  await assert.rejects(
    async () =>
      harness.storage.transactTree(0, 'op-revision-stale', { operation: 'stale' }, () => null),
    { code: 'TREE_CONFLICT' },
  );
});

withBackends('an undefined transaction result replays as null', async (harness) => {
  const document = await createDocument(harness, 'op-void-result');
  const first = await harness.storage.transactDocument(
    document.id,
    undefined,
    'op-void',
    { operation: 'void' },
    () => undefined,
  );
  assert.equal(first, undefined);
  const replay = await harness.storage.transactDocument(
    document.id,
    undefined,
    'op-void',
    { operation: 'void' },
    () => assert.fail('a replay must not run its mutator'),
  );
  assert.equal(replay, null);
});
