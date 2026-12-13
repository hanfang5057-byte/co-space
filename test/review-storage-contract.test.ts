import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IDBCursor, IDBFactory } from 'fake-indexeddb';
import { DatabaseSync } from 'node:sqlite';
import { IndexedDbReviewStorage } from '../packages/storage-indexeddb/index.ts';
import {
  SqliteReviewStorage,
  initializeReviewKernelState,
} from '../packages/storage-sqlite/src/review-storage.ts';
import type { ReviewStorage, ReviewTree } from '../packages/review-core/index.ts';
import { createHarness, seedUnreadableDocument, withBackends } from './support/storage.ts';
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

test('SQLite edits only the target document and rolls back when saving its replay fails', async () => {
  const { harness, dispose } = createHarness('SQLite');
  try {
    const { storage, kernel, changes } = harness;
    assert.ok(storage instanceof SqliteReviewStorage);
    const target = await createDocument(harness, 'create-target', 'Original');
    const unrelated = await createDocument(harness, 'create-unrelated', 'Unrelated');
    await kernel.saveInstructions({
      scope: 'document',
      docId: unrelated.id,
      content: 'Unrelated instructions',
      baseVersion: 0,
      operationId: 'unrelated-instructions',
    });
    // A single-document operation should never need to parse these records.
    storage.db
      .prepare("UPDATE review_kernel_documents SET payload='{}' WHERE id=?")
      .run(unrelated.id);
    storage.db
      .prepare("UPDATE review_kernel_nodes SET payload='{}' WHERE id=?")
      .run(`document:${unrelated.id}`);
    assert.throws(() => storage.readTree(), { code: 'UNSUPPORTED_SCHEMA' });
    assert.equal((await kernel.readDocument(target.id))?.content, 'Original');
    const unchangedRows = () => ({
      other: storage.db
        .prepare('SELECT * FROM review_kernel_documents WHERE id<>? ORDER BY position')
        .all(target.id),
      nodes: storage.db.prepare('SELECT * FROM review_kernel_nodes ORDER BY position').all(),
      layout: storage.db.prepare('SELECT * FROM review_kernel_layout').all(),
      instructions: storage.db.prepare('SELECT * FROM review_kernel_instructions').all(),
    });
    const unrelatedBefore = unchangedRows();
    const before = await harness.snapshot();
    const changeCount = changes.length;
    const edit = {
      docId: target.id,
      baseVersion: 0,
      content: 'Edited',
      operationId: 'isolated-edit',
    };
    storage.db.exec(`
      CREATE TEMP TRIGGER reject_edit_replay BEFORE INSERT ON review_kernel_operations
      WHEN NEW.id='isolated-edit'
      BEGIN SELECT RAISE(ABORT, 'injected replay failure'); END;
    `);
    await assert.rejects(async () => kernel.updateContent(edit), /injected replay failure/);
    assert.equal(await harness.snapshot(), before);
    assert.equal(changes.length, changeCount);

    storage.db.exec('DROP TRIGGER reject_edit_replay');
    // Fire if the write path even tries to update an unrelated document.
    storage.db.exec(`
      CREATE TEMP TRIGGER reject_unrelated_edit BEFORE UPDATE ON review_kernel_documents
      WHEN OLD.payload='{}'
      BEGIN SELECT RAISE(ABORT, 'unrelated document was written'); END;
    `);
    const edited = await kernel.updateContent(edit);
    assert.equal(edited.content, edit.content);
    assert.equal(edited.version, 1);
    assert.deepEqual(unchangedRows(), unrelatedBefore);
    assert.deepEqual(await kernel.updateContent(edit), edited);
    assert.equal((await kernel.readDocument(target.id))?.version, 1);
    assert.equal(changes.length, changeCount + 1);
  } finally {
    harness.close();
    dispose();
  }
});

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

withBackends(
  'deletion rolls back on history failure and retries with the same ID',
  async (harness) => {
    const secret = 'PRIVATE-DELETED-BODY';
    const document = await createDocument(harness, 'create-removed', secret);
    const kept = await createDocument(harness, 'create-kept', 'kept body');
    const proposed = await harness.kernel.propose({
      docId: document.id,
      baseVersion: 0,
      from: 0,
      to: 0,
      expected: '',
      replacement: 'Changed ',
      operationId: 'propose-removed',
    });
    const decision = {
      docId: document.id,
      suggestionId: proposed.suggestion.id,
      decision: 'accept' as const,
      operationId: 'decide-removed',
    };
    const accepted = await harness.kernel.decide(decision);
    assert.equal(accepted.status, 'accepted');
    const instructions = {
      scope: 'document' as const,
      docId: document.id,
      content: 'PRIVATE-DOCUMENT-RULE',
      baseVersion: 0,
      operationId: 'instructions-removed',
    };
    await harness.kernel.saveInstructions(instructions);

    const legacyId = 'zz-legacy-decision';
    let stopFailure: () => void;
    let cleanupAttempts = 0;
    if (harness.storage instanceof SqliteReviewStorage) {
      const db = harness.storage.db;
      db.prepare('INSERT INTO review_kernel_operations VALUES(?,?,?,1)').run(
        legacyId,
        'legacy-digest',
        JSON.stringify(accepted),
      );
      db.exec(`
      CREATE TEMP TRIGGER reject_history_update
      BEFORE UPDATE OF result ON review_kernel_operations
      WHEN OLD.id = '${legacyId}'
      BEGIN SELECT RAISE(ABORT, 'injected history failure'); END;
    `);
      stopFailure = () => db.exec('DROP TRIGGER reject_history_update');
    } else {
      const factory = harness.factory;
      assert.ok(factory);
      const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const request = factory.open('cospace-review-prototype');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const tx = db.transaction('operations', 'readwrite');
          tx.objectStore('operations').add({
            id: legacyId,
            fingerprint: JSON.stringify({
              operation: 'decideBatch',
              input: [{ ...decision, content: secret }],
            }),
            result: [accepted],
          });
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
        });
      } finally {
        db.close();
      }
      const { update } = IDBCursor.prototype;
      const cursorUpdate = mock.method(
        IDBCursor.prototype,
        'update',
        function (this: IDBCursor, value: unknown) {
          cleanupAttempts += 1;
          if (this.primaryKey === legacyId) throw new Error('injected history failure');
          return update.call(this, value);
        },
      );
      stopFailure = () => cursorUpdate.mock.restore();
    }

    const before = await harness.snapshot();
    const changesBefore = harness.changes.length;
    const deletion = {
      docId: document.id,
      baseTreeRevision: (await harness.kernel.readTree()).treeRevision,
      operationId: 'delete-removed',
    };
    try {
      await assert.rejects(harness.kernel.deleteDocument(deletion), /injected history failure/);
      if (harness.factory) assert.ok(cleanupAttempts > 1);
    } finally {
      stopFailure();
    }
    assert.equal(await harness.snapshot(), before);
    assert.equal(harness.changes.length, changesBefore);
    assert.deepEqual(await harness.kernel.decide(decision), accepted);

    const deleted = await harness.kernel.deleteDocument(deletion);
    assert.deepEqual(await harness.kernel.deleteDocument(deletion), deleted);
    assert.equal((await harness.kernel.readTree()).treeRevision, deletion.baseTreeRevision + 1);
    assert.equal(await harness.kernel.readReviewDocument(document.id), null);
    assert.equal((await harness.kernel.readReviewDocument(kept.id))?.content, 'kept body');
    assert.equal(await harness.storage.readInstructions('document', document.id), null);
    assert.equal(harness.changes.length, changesBefore + 1);
    const after = await harness.snapshot();
    assert.ok(!after.includes(secret), 'deleted content survived in replay history');
    assert.ok(
      !after.includes(instructions.content),
      'deleted instructions survived in replay history',
    );
    await assert.rejects(async () => harness.kernel.decide(decision), {
      code: 'OPERATION_EXPIRED',
    });
    await assert.rejects(async () => createDocument(harness, legacyId), {
      code: 'OPERATION_EXPIRED',
    });
  },
);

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
