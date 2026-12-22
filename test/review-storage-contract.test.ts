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
import {
  documentSummary,
  renameDocumentTitle,
  ReviewKernel,
} from '../packages/review-core/index.ts';
import type { ReviewStorage, ReviewTree } from '../packages/review-core/index.ts';
import { createHarness, seedUnreadableDocument, withBackends } from './support/storage.ts';
import type { StorageHarness } from './support/storage.ts';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';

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

for (const name of ['SQLite', 'fake-indexeddb'] as const) {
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
  'accepting one overlapping suggestion, discarding its conflict and reopening restores editing',
  async (harness) => {
    const document = await createDocument(harness, 'create-conflict', 'alpha');
    await harness.storage.transactDocument(
      document.id,
      undefined,
      'seed-overlap',
      { operation: 'seed-overlap' },
      (current) => {
        current.suggestions.push(
          {
            id: 'first',
            status: 'pending',
            baseVersion: 0,
            from: 0,
            to: 1,
            expected: 'a',
            replacement: 'A',
            order: 1,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
          {
            id: 'second',
            status: 'pending',
            baseVersion: 0,
            from: 0,
            to: 5,
            expected: 'alpha',
            replacement: 'ALPHA',
            order: 2,
            createdAt: '2026-01-01T00:00:00.000Z',
          },
        );
        return current.version;
      },
    );
    const accepted = await harness.kernel.decide({
      docId: document.id,
      suggestionId: 'first',
      decision: 'accept',
      operationId: 'accept-first',
    });
    assert.equal(accepted.status, 'accepted');
    const afterAccept = await harness.storage.readDocument(document.id);
    assert.ok(afterAccept);
    assert.equal(afterAccept.content, 'Alpha');
    assert.equal(afterAccept.version, 1);
    assert.equal(
      afterAccept.suggestions.find((item) => item.id === 'second')?.status,
      'conflicted',
    );
    assert.equal((await harness.kernel.readReviewDocument(document.id))?.editable, false);

    const discarded = await harness.kernel.decide({
      docId: document.id,
      suggestionId: 'second',
      decision: 'reject',
      operationId: 'discard-conflict',
    });
    assert.equal(discarded.status, 'rejected');
    const afterDiscard = await harness.storage.readDocument(document.id);
    assert.ok(afterDiscard);
    assert.equal(afterDiscard.content, 'Alpha');
    assert.equal(afterDiscard.version, 1);
    assert.equal(afterDiscard.suggestions.find((item) => item.id === 'second')?.status, 'rejected');
    assert.equal(afterDiscard.comments.length, 0);
    assert.equal((await harness.kernel.readReviewDocument(document.id))?.editable, true);

    // Reopen the persisted profile through a fresh storage/kernel pair.
    let reopened: ReviewKernel;
    let closeReopened: () => void = () => {};
    if (harness.storage instanceof SqliteReviewStorage) {
      const storage = new SqliteReviewStorage(harness.databasePath!);
      reopened = new ReviewKernel(storage);
      closeReopened = () => storage.close();
    } else {
      const storage = new IndexedDbReviewStorage({ indexedDB: harness.factory! });
      reopened = new ReviewKernel(storage);
      closeReopened = () => {};
    }
    try {
      const persisted = await reopened.storage.readDocument(document.id);
      assert.ok(persisted);
      assert.equal(persisted.content, 'Alpha');
      assert.equal(persisted.version, 1);
      assert.deepEqual(persisted.suggestions.map((item) => item.status).sort(), [
        'accepted',
        'rejected',
      ]);
      const presented = await reopened.readReviewDocument(document.id);
      assert.equal(presented?.editable, true);
      assert.equal(presented?.suggestions.length, 0);
    } finally {
      closeReopened();
    }
  },
);

withBackends(
  'title source of truth follows all content commits, historical rows and same-content renames',
  async (harness) => {
    const historical = await createDocument(harness, 'title-historical', '# Old\n\nBody');
    await harness.storage.transactDocument(
      historical.id,
      undefined,
      'title-historical-seed',
      { operation: 'title-historical-seed' },
      (document) => {
        document.content = '# Q4_plan #1\n\nBody';
        document.title = 'Q4plan 1';
        return document.version;
      },
    );
    let presented = await harness.kernel.readReviewDocument(historical.id);
    assert.equal(presented?.title, 'Q4_plan #1');
    let list = await harness.kernel.listDocuments();
    assert.equal(
      documentSummary(list.find((item) => item.id === historical.id)!).title,
      'Q4_plan #1',
    );
    const current = await harness.storage.readDocument(historical.id);
    assert.ok(current);
    const sameContent = renameDocumentTitle(current.content, 'Q4_plan #1');
    assert.equal(sameContent, current.content);
    const unchanged = await harness.kernel.updateContent({
      docId: historical.id,
      baseVersion: current.version,
      content: sameContent,
      operationId: 'title-same-content-rename',
    });
    assert.equal(unchanged.unchanged, true);
    assert.equal((await harness.storage.readDocument(historical.id))?.title, 'Q4_plan #1');
    assert.equal((await harness.kernel.readReviewDocument(historical.id))?.title, 'Q4_plan #1');

    const single = await createDocument(harness, 'title-single', '# Old\n\nBody');
    const singleProposal = await harness.kernel.propose({
      docId: single.id,
      baseVersion: 0,
      from: 2,
      to: 5,
      expected: 'Old',
      replacement: 'New',
      operationId: 'title-single-propose',
    });
    await harness.kernel.decide({
      docId: single.id,
      suggestionId: singleProposal.suggestion.id,
      decision: 'accept',
      operationId: 'title-single-accept',
    });
    presented = await harness.kernel.readReviewDocument(single.id);
    assert.equal(presented?.title, 'New');
    assert.equal(presented?.content, '# New\n\nBody');
    list = await harness.kernel.listDocuments();
    assert.equal(documentSummary(list.find((item) => item.id === single.id)!).title, 'New');

    const batch = await createDocument(harness, 'title-batch', '# Alpha\n\nBody stays');
    const first = await harness.kernel.propose({
      docId: batch.id,
      baseVersion: 0,
      from: 2,
      to: 7,
      expected: 'Alpha',
      replacement: 'Beta',
      operationId: 'title-batch-propose-1',
    });
    await harness.kernel.decideBatch(
      [
        {
          docId: batch.id,
          suggestionId: first.suggestion.id,
          decision: 'accept',
          operationId: 'title-batch-accept-1',
        },
      ],
      (await harness.storage.readDocument(batch.id))?.revision,
    );
    presented = await harness.kernel.readReviewDocument(batch.id);
    assert.equal(presented?.title, 'Beta');
    assert.equal(presented?.content, '# Beta\n\nBody stays');
    list = await harness.kernel.listDocuments();
    assert.equal(documentSummary(list.find((item) => item.id === batch.id)!).title, 'Beta');

    const rename = await createDocument(
      harness,
      'title-rename',
      '# Old\n\nBody paragraph\n\nOther',
    );
    const renamedContent = renameDocumentTitle('# Old\n\nBody paragraph\n\nOther', 'Report #');
    assert.equal(renamedContent, '# Report \\#\n\nBody paragraph\n\nOther');
    await harness.kernel.updateContent({
      docId: rename.id,
      baseVersion: 0,
      content: renamedContent,
      operationId: 'title-rename-update',
    });
    assert.equal((await harness.kernel.readReviewDocument(rename.id))?.title, 'Report #');

    // Reopen after rename, edit an unrelated paragraph, then reopen again.
    let reopened: ReviewKernel;
    let closeReopened: () => void = () => {};
    if (harness.storage instanceof SqliteReviewStorage) {
      const storage = new SqliteReviewStorage(harness.databasePath!);
      reopened = new ReviewKernel(storage);
      closeReopened = () => storage.close();
    } else {
      const storage = new IndexedDbReviewStorage({ indexedDB: harness.factory! });
      reopened = new ReviewKernel(storage);
      closeReopened = () => {};
    }
    try {
      const afterRename = await reopened.readReviewDocument(rename.id);
      assert.equal(afterRename?.title, 'Report #');
      assert.equal(afterRename?.content, renamedContent);
      await reopened.updateContent({
        docId: rename.id,
        baseVersion: afterRename!.version,
        content: renamedContent.replace('Other', 'Other edited'),
        operationId: 'title-rename-body-edit',
      });
      assert.equal((await reopened.readReviewDocument(rename.id))?.title, 'Report #');
    } finally {
      closeReopened();
    }
    let reopenedAgain: ReviewKernel;
    let closeAgain: () => void = () => {};
    if (harness.storage instanceof SqliteReviewStorage) {
      const storage = new SqliteReviewStorage(harness.databasePath!);
      reopenedAgain = new ReviewKernel(storage);
      closeAgain = () => storage.close();
    } else {
      const storage = new IndexedDbReviewStorage({ indexedDB: harness.factory! });
      reopenedAgain = new ReviewKernel(storage);
      closeAgain = () => {};
    }
    try {
      const final = await reopenedAgain.readReviewDocument(rename.id);
      assert.equal(final?.title, 'Report #');
      assert.equal(final?.content, '# Report \\#\n\nBody paragraph\n\nOther edited');
      assert.equal((await reopenedAgain.storage.readDocument(rename.id))?.title, 'Report #');
    } finally {
      closeAgain();
    }
  },
);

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
      if (harness.factory) assert.ok(cleanupAttempts > 0);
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

const realChromiumUpgradeEntry = String.raw`
  import { IndexedDbReviewStorage } from './packages/storage-indexeddb/index.ts';
  import { exportBackupText } from './packages/storage-indexeddb/backup-export.ts';
  import { validateBackup } from './packages/storage-indexeddb/backup.ts';

  if (window.__secondaryOpenRole) {
    const secondaryStorage = new IndexedDbReviewStorage({openTimeoutMs: 150});
    window.__secondaryRead = async () => {
      const started = performance.now();
      try {
        const document = await secondaryStorage.readDocument('legacy-doc');
        return {
          ok: true,
          content: document && document.content,
          elapsed: performance.now() - started,
        };
      } catch (error) {
        return {
          ok: false,
          code: error && error.code,
          reason: error && error.details && error.details.reason,
          elapsed: performance.now() - started,
        };
      }
    };
  }

  const DB_NAME = 'cospace-review-prototype';
  const DATE = '2026-01-01T00:00:00.000Z';
  const legacyDocument = {
    id: 'legacy-doc', title: 'Legacy', body: 'Original body', version: 0, revision: 1,
    suggestions: [], comments: [], parentId: null, sortOrder: 0,
    createdAt: DATE, updatedAt: DATE,
  };
  const legacyOperation = {
    id: 'legacy-op',
    fingerprint: JSON.stringify({operation: 'legacy-write'}),
    documentId: 'legacy-doc',
    result: {saved: 'replayed'},
  };
  const openAt = (factory, version) =>
    new Promise((resolve, reject) => {
      const request = factory.open(DB_NAME, version);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains('documents'))
          db.createObjectStore('documents', {keyPath: 'id'});
        if (!db.objectStoreNames.contains('operations')) {
          const operations = db.createObjectStore('operations', {keyPath: 'id'});
          operations.createIndex('documentId', 'documentId', {unique: false});
        }
        if (!db.objectStoreNames.contains('folders'))
          db.createObjectStore('folders', {keyPath: 'id'});
        if (!db.objectStoreNames.contains('meta'))
          db.createObjectStore('meta', {keyPath: 'key'});
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  const openCurrent = () =>
    new Promise((resolve, reject) => {
      const request = indexedDB.open(DB_NAME);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  const seedLegacy = async () => {
    await new Promise((resolve, reject) => {
      const request = indexedDB.deleteDatabase(DB_NAME);
      request.onsuccess = () => resolve();
      request.onerror = () => reject(request.error);
      request.onblocked = () => reject(new Error('delete blocked'));
    });
    const db = await openAt(indexedDB, 3);
    await new Promise((resolve, reject) => {
      const tx = db.transaction(['documents', 'operations', 'meta'], 'readwrite');
      tx.objectStore('documents').put(structuredClone(legacyDocument));
      tx.objectStore('operations').put(structuredClone(legacyOperation));
      tx.objectStore('meta').put({key: 'treeRevision', value: 5});
      tx.oncomplete = () => resolve();
      tx.onabort = tx.onerror = () => reject(tx.error);
    });
    db.close();
  };
  const countStore = (db, name) =>
    new Promise((resolve, reject) => {
      const request = db.transaction(name).objectStore(name).count();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  const openLegacyWorker = async () => {
    const workerSource =
      'self.conn = null;' +
      'self.onmessage = function (event) {' +
      '  if (event.data === "close") {' +
      '    if (self.conn) self.conn.close();' +
      '    self.postMessage("closed");' +
      '    return;' +
      '  }' +
      '  var request = indexedDB.open("' + DB_NAME + '", 3);' +
      '  request.onsuccess = function () {' +
      '    self.conn = request.result;' +
      '    self.conn.onversionchange = function () { self.postMessage("versionchange"); };' +
      '    self.postMessage("open");' +
      '  };' +
      '  request.onerror = function () { self.postMessage("error"); };' +
      '};';
    const url = URL.createObjectURL(new Blob([workerSource], {type: 'text/javascript'}));
    const worker = new Worker(url);
    await new Promise((resolve, reject) => {
      worker.onmessage = (event) => {
        if (event.data === 'open') resolve();
        else if (event.data === 'error') reject(new Error('old worker connection failed'));
      };
      worker.postMessage('open');
    });
    let closed = false;
    return {
      async close() {
        if (closed) return;
        closed = true;
        await new Promise((resolve) => {
          worker.onmessage = (event) => {
            if (event.data === 'closed') resolve();
          };
          worker.postMessage('close');
        });
        worker.terminate();
        URL.revokeObjectURL(url);
      },
    };
  };

  window.__blockedUpgradeProbe = async () => {
    await seedLegacy();
    const oldConnection = await openLegacyWorker();
    const storage = new IndexedDbReviewStorage({openTimeoutMs: 150});
    const attempt = async () => {
      const started = performance.now();
      try {
        const document = await storage.readDocument('legacy-doc');
        return {
          ok: true,
          content: document && document.content,
          elapsed: performance.now() - started,
        };
      } catch (error) {
        return {
          ok: false,
          code: error && error.code,
          reason: error && error.details && error.details.reason,
          elapsed: performance.now() - started,
        };
      }
    };
    const first = await attempt();
    const concurrent = await Promise.all([attempt(), attempt(), attempt()]);
    const earlyRetry = await attempt();
    await oldConnection.close();
    const retried = await storage.readDocument('legacy-doc');
    const db = await openCurrent();
    const placements = await countStore(db, 'placements');
    const version = db.version;
    db.close();
    return {
      first,
      concurrent,
      earlyRetry,
      retryContent: retried && retried.content,
      retryRevision: retried && retried.revision,
      placements,
      version,
    };
  };

  const createSecondaryContext = async (role) => {
    const frame = document.createElement('iframe');
    frame.style.cssText =
      'position:fixed;left:-20px;top:-20px;width:10px;height:10px;opacity:0;pointer-events:none';
    frame.srcdoc =
      '<!doctype html><title>' + role + '</title>' +
      '<script>window.__secondaryOpenRole=' + JSON.stringify(role) + ';</script>' +
      '<script src="/app.js"></script>';
    document.body.append(frame);
    await new Promise((resolve, reject) => {
      frame.onload = () => resolve();
      frame.onerror = () => reject(new Error('secondary frame failed to load'));
    });
    for (let index = 0; index < 100; index += 1) {
      if (
        frame.contentWindow &&
        typeof frame.contentWindow.__secondaryRead === 'function'
      )
        return {frame, read: () => frame.contentWindow.__secondaryRead()};
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('secondary storage context did not load');
  };

  window.__crossContextUpgradeProbe = async () => {
    await seedLegacy();
    const oldConnection = await openLegacyWorker();
    const firstContext = await createSecondaryContext('first-v4');
    const secondContext = await createSecondaryContext('second-v4');
    let first;
    let second;
    let retryContent = '';
    let replay;
    let mutatorCalled = true;
    let treeRevision = -1;
    let placements = -1;
    let version = -1;
    try {
      const firstStarted = performance.now();
      const firstPromise = firstContext.read().then((result) => ({
        ...result,
        measured: performance.now() - firstStarted,
      }));
      await new Promise((resolve) => setTimeout(resolve, 30));
      const secondStarted = performance.now();
      const secondPromise = secondContext.read().then((result) => ({
        ...result,
        measured: performance.now() - secondStarted,
      }));
      [first, second] = await Promise.all([firstPromise, secondPromise]);
      await oldConnection.close();
      const retryStorage = new IndexedDbReviewStorage({openTimeoutMs: 1000});
      const retried = await retryStorage.readDocument('legacy-doc');
      retryContent = retried && retried.content;
      mutatorCalled = false;
      replay = await retryStorage.transactDocument(
        'legacy-doc',
        retried && retried.revision,
        'legacy-op',
        {operation: 'legacy-write'},
        () => {
          mutatorCalled = true;
          return {mutated: true};
        },
      );
      treeRevision = (await retryStorage.readTree()).treeRevision;
      const db = await openCurrent();
      placements = await countStore(db, 'placements');
      version = db.version;
      db.close();
    } finally {
      await oldConnection.close();
      firstContext.frame.remove();
      secondContext.frame.remove();
    }
    return {
      first: {...first, elapsed: first.measured},
      second: {...second, elapsed: second.measured},
      retryContent,
      replay,
      mutatorCalled,
      treeRevision,
      placements,
      version,
    };
  };

  window.__nearDeadlineUpgradeProbe = async () => {
    await seedLegacy();
    const oldConnection = await openLegacyWorker();
    const originalPut = IDBObjectStore.prototype.put;
    let slowed = false;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === 'placements' && !slowed) {
        slowed = true;
        const until = performance.now() + 300;
        while (performance.now() < until) {}
      }
      return originalPut.call(this, value, key);
    };
    const storage = new IndexedDbReviewStorage({openTimeoutMs: 200});
    const started = performance.now();
    let result;
    try {
      const pending = storage.readDocument('legacy-doc');
      await new Promise((resolve) => setTimeout(resolve, 120));
      await oldConnection.close();
      const document = await pending;
      result = {
        ok: true,
        content: document && document.content,
        elapsed: performance.now() - started,
      };
    } catch (error) {
      result = {
        ok: false,
        code: error && error.code,
        reason: error && error.details && error.details.reason,
        message: String(error && error.message ? error.message : error),
        elapsed: performance.now() - started,
      };
    } finally {
      IDBObjectStore.prototype.put = originalPut;
      await oldConnection.close();
    }
    const db = await openCurrent();
    const placements = await countStore(db, 'placements');
    const version = db.version;
    db.close();
    return {result, slowed, placements, version};
  };

  window.__interruptedUpgradeProbe = async () => {
    await seedLegacy();
    const storage = new IndexedDbReviewStorage({openTimeoutMs: 500});
    const originalPut = IDBObjectStore.prototype.put;
    let injected = false;
    IDBObjectStore.prototype.put = function (value, key) {
      if (this.name === 'placements' && !injected) {
        injected = true;
        throw new Error('injected upgrade interruption');
      }
      return originalPut.call(this, value, key);
    };
    let failure;
    try {
      await storage.readDocument('legacy-doc');
      failure = {ok: true};
    } catch (error) {
      failure = {
        ok: false,
        message: String(error && error.message ? error.message : error),
      };
    } finally {
      IDBObjectStore.prototype.put = originalPut;
    }

    const raw = await openCurrent();
    const versionAfterFailure = raw.version;
    const storesAfterFailure = [...raw.objectStoreNames].sort();
    let backupDocuments = -1;
    let backupPreserved = -1;
    let backupBody = '';
    try {
      const backup = await exportBackupText(raw, 32 * 1024 * 1024);
      const parsed = JSON.parse(backup);
      const validated = validateBackup(parsed, 3);
      backupDocuments = validated.stores.documents.length;
      backupPreserved = validated.preserved;
      backupBody = validated.stores.documents[0]?.body ?? '';
    } catch (error) {
      backupBody = 'backup failed: ' + String(error && error.message ? error.message : error);
    } finally {
      raw.close();
    }

    const retried = new IndexedDbReviewStorage({openTimeoutMs: 500});
    const documentAfter = await retried.readDocument('legacy-doc');
    let mutatorCalled = false;
    const replay = await retried.transactDocument(
      'legacy-doc',
      documentAfter && documentAfter.revision,
      'legacy-op',
      {operation: 'legacy-write'},
      () => {
        mutatorCalled = true;
        return {mutated: true};
      },
    );
    const tree = await retried.readTree();
    const final = await openCurrent();
    const counts = {
      documents: await countStore(final, 'documents'),
      operations: await countStore(final, 'operations'),
      placements: await countStore(final, 'placements'),
    };
    const finalVersion = final.version;
    final.close();

    const reopened = new IndexedDbReviewStorage({openTimeoutMs: 500});
    const reread = await reopened.readDocument('legacy-doc');
    const reopenedTree = await reopened.readTree();
    return {
      failure,
      versionAfterFailure,
      storesAfterFailure,
      backupDocuments,
      backupPreserved,
      backupBody,
      documentContent: documentAfter && documentAfter.content,
      replay,
      mutatorCalled,
      treeRevision: tree.treeRevision,
      counts,
      finalVersion,
      rereadContent: reread && reread.content,
      rereadTreeRevision: reopenedTree.treeRevision,
    };
  };
`;

test(
  'real Chromium IndexedDB reports blocked upgrades with a bounded retry and recovers interrupted upgrades',
  {
    skip: chromeBinary ? false : 'Chrome unavailable',
    timeout: 120_000,
  },
  async () => {
    await withBrowserPage(realChromiumUpgradeEntry, async (page) => {
      await until(
        () =>
          page.evaluate(
            'typeof window.__blockedUpgradeProbe === "function" && typeof window.__crossContextUpgradeProbe === "function" && typeof window.__nearDeadlineUpgradeProbe === "function" && typeof window.__interruptedUpgradeProbe === "function"',
          ),
        'The real IndexedDB probes did not load',
      );
      interface BlockedAttempt {
        ok: boolean;
        code?: string;
        reason?: string;
        elapsed: number;
      }
      const assertBoundedBlocked = (attempt: BlockedAttempt, label: string) => {
        assert.equal(attempt.ok, false, label);
        assert.equal(attempt.code, 'CONFLICT', label);
        assert.equal(attempt.reason, 'upgrade_blocked', label);
        assert.ok(attempt.elapsed >= 100, `${label} duration ${attempt.elapsed}`);
        assert.ok(attempt.elapsed < 1500, `${label} duration ${attempt.elapsed}`);
      };
      const blocked = (await page.evaluate('window.__blockedUpgradeProbe()')) as {
        first: BlockedAttempt;
        concurrent: BlockedAttempt[];
        earlyRetry: BlockedAttempt;
        retryContent: string;
        retryRevision: number;
        placements: number;
        version: number;
      };
      assertBoundedBlocked(blocked.first, 'first blocked open');
      assert.equal(blocked.concurrent.length, 3);
      for (const [index, attempt] of blocked.concurrent.entries())
        assertBoundedBlocked(attempt, `concurrent blocked open ${index}`);
      assertBoundedBlocked(blocked.earlyRetry, 'early retry while old connection stays open');
      assert.equal(blocked.retryContent, 'Original body');
      assert.equal(blocked.retryRevision, 1);
      assert.equal(blocked.placements, 1);
      assert.equal(blocked.version, 4);

      const crossContext = (await page.evaluate('window.__crossContextUpgradeProbe()')) as {
        first: BlockedAttempt;
        second: BlockedAttempt;
        retryContent: string;
        replay: unknown;
        mutatorCalled: boolean;
        treeRevision: number;
        placements: number;
        version: number;
      };
      assertBoundedBlocked(crossContext.first, 'first context v4 open');
      assert.equal(crossContext.first.reason, 'upgrade_blocked');
      assert.equal(crossContext.second.ok, false);
      assert.equal(crossContext.second.code, 'CONFLICT');
      assert.equal(crossContext.second.reason, 'upgrade_timeout');
      assert.ok(
        crossContext.second.elapsed >= 100 && crossContext.second.elapsed < 1500,
        `second context duration ${crossContext.second.elapsed}`,
      );
      assert.equal(crossContext.retryContent, 'Original body');
      assert.deepEqual(crossContext.replay, { saved: 'replayed' });
      assert.equal(crossContext.mutatorCalled, false);
      assert.equal(crossContext.treeRevision, 5);
      assert.equal(crossContext.placements, 1);
      assert.equal(crossContext.version, 4);

      const nearDeadline = (await page.evaluate('window.__nearDeadlineUpgradeProbe()')) as {
        result: BlockedAttempt & { content?: string; message?: string };
        slowed: boolean;
        placements: number;
        version: number;
      };
      assert.equal(nearDeadline.result.ok, true, JSON.stringify(nearDeadline.result));
      assert.equal(nearDeadline.result.content, 'Original body');
      assert.ok(
        nearDeadline.result.elapsed >= 300,
        `migration duration ${nearDeadline.result.elapsed}`,
      );
      assert.equal(nearDeadline.slowed, true);
      assert.equal(nearDeadline.placements, 1);
      assert.equal(nearDeadline.version, 4);

      const interrupted = (await page.evaluate('window.__interruptedUpgradeProbe()')) as {
        failure: { ok: boolean; message?: string };
        versionAfterFailure: number;
        storesAfterFailure: string[];
        backupDocuments: number;
        backupPreserved: number;
        backupBody: string;
        documentContent: string;
        replay: unknown;
        mutatorCalled: boolean;
        treeRevision: number;
        counts: { documents: number; operations: number; placements: number };
        finalVersion: number;
        rereadContent: string;
        rereadTreeRevision: number;
      };
      assert.equal(interrupted.failure.ok, false);
      assert.equal(interrupted.versionAfterFailure, 3);
      assert.deepEqual(interrupted.storesAfterFailure, [
        'documents',
        'folders',
        'meta',
        'operations',
      ]);
      assert.equal(interrupted.backupDocuments, 1);
      assert.equal(interrupted.backupPreserved, 0);
      assert.equal(interrupted.backupBody, 'Original body');
      assert.equal(interrupted.documentContent, 'Original body');
      assert.deepEqual(interrupted.replay, { saved: 'replayed' });
      assert.equal(interrupted.mutatorCalled, false);
      assert.equal(interrupted.treeRevision, 5);
      assert.deepEqual(interrupted.counts, { documents: 1, operations: 1, placements: 1 });
      assert.equal(interrupted.finalVersion, 4);
      assert.equal(interrupted.rereadContent, 'Original body');
      assert.equal(interrupted.rereadTreeRevision, 5);
    });
  },
);
