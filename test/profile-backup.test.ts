import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { IDBObjectStore } from 'fake-indexeddb';
import { createHarness } from './support/storage.ts';
import type { StorageHarness } from './support/storage.ts';
import { readRawStores } from './support/indexeddb.ts';

/** Create `count` documents of roughly `size` characters each. */
async function seedDocuments(
  harness: StorageHarness,
  count: number,
  size: number,
  prefix = 'seed',
): Promise<void> {
  for (let index = 0; index < count; index += 1) {
    const tree = await harness.kernel.readTree();
    await harness.kernel.createDocument({
      content: `${prefix}-${index}-${'x'.repeat(size)}`,
      baseTreeRevision: tree.treeRevision,
      operationId: `${prefix}-${index}`,
    });
  }
}

interface BackupDocument {
  id: string;
  title: string;
  body: string;
  version: number;
  revision: number;
  comments: unknown[];
  suggestions: unknown[];
  parentId?: string | null;
}

function storageOf(harness: StorageHarness) {
  const storage = harness.storage;
  if (!('estimateBackup' in storage) || typeof storage.estimateBackup !== 'function')
    throw new Error('expected the IndexedDB backup surface');
  return storage;
}

test('the backup estimate tracks the real archive size', async () => {
  const { harness, dispose } = createHarness('IndexedDB');
  try {
    await seedDocuments(harness, 10, 4096);
    const storage = storageOf(harness);
    const estimate = await storage.estimateBackup();
    const text = await storage.exportBackupText();
    const actual = new TextEncoder().encode(text).byteLength;
    assert.ok(estimate.documents === 10);
    assert.ok(estimate.operations >= 10);
    assert.ok(estimate.historyBytes > 0);
    const drift = Math.abs(actual - estimate.bytes) / actual;
    assert.ok(drift < 0.05, `estimate drifted by ${(drift * 100).toFixed(1)}%`);
  } finally {
    harness.close();
    dispose();
  }
});

test('an oversized profile fails before the archive is serialized', async () => {
  const { harness, dispose } = createHarness('IndexedDB', { backupByteLimit: 4096 });
  try {
    await seedDocuments(harness, 8, 1024);
    const storage = storageOf(harness);
    const estimate = await storage.estimateBackup();
    await assert.rejects(
      () => storage.exportBackupText(),
      (error: { code?: string; details?: { estimatedBytes?: number; historyBytes?: number } }) => {
        assert.equal(error.code, 'RESULT_TOO_LARGE');
        assert.ok((error.details?.estimatedBytes ?? 0) > 4096);
        assert.ok((error.details?.historyBytes ?? 0) > 0);
        return true;
      },
    );
    assert.ok(estimate.bytes > 4096);
  } finally {
    harness.close();
    dispose();
  }
});

test('restoring keeps unreadable documents and reports how many were preserved', async () => {
  const source = createHarness('IndexedDB');
  const target = createHarness('IndexedDB');
  try {
    await seedDocuments(source.harness, 1, 16, 'original');
    const sourceStorage = storageOf(source.harness);
    const backup = JSON.parse(await sourceStorage.exportBackupText()) as {
      stores: { documents: unknown[] };
    };
    const valid = backup.stores.documents[0] as BackupDocument;
    assert.ok(valid);
    backup.stores.documents.push({ id: 'broken', body: 'recoverable' });

    const targetStorage = storageOf(target.harness);
    const restored = await targetStorage.restoreBackupText(JSON.stringify(backup));
    assert.deepEqual(restored, { documents: 2, folders: 0, preserved: 1 });
    // Invalid rows are preserved for explicit repair, never mistaken for an
    // absent document. Both storage backends fail closed on a direct read.
    await assert.rejects(() => target.harness.kernel.readDocument('broken'), {
      code: 'UNSUPPORTED_SCHEMA',
    });
    assert.ok(await target.harness.kernel.readDocument(valid.id));

    const integrity = await targetStorage.inspectIntegrity();
    assert.equal(integrity.documents, 1);
    assert.equal(integrity.folders, 0);

    const raw = await readRawStores(target.harness.factory!);
    assert.deepEqual(raw.documents.map((row) => row.id).sort(), [valid.id, 'broken'].sort());
  } finally {
    source.harness.close();
    source.dispose();
    target.harness.close();
    target.dispose();
  }
});

test('restoring still rejects a document whose folder is missing', async () => {
  const source = createHarness('IndexedDB');
  const target = createHarness('IndexedDB');
  try {
    await seedDocuments(source.harness, 1, 16, 'original');
    const backup = JSON.parse(await storageOf(source.harness).exportBackupText()) as {
      stores: { documents: unknown[] };
    };
    const document = backup.stores.documents[0] as BackupDocument;
    assert.ok(document);
    document.parentId = 'ghost-folder';
    await assert.rejects(
      () => storageOf(target.harness).restoreBackupText(JSON.stringify(backup)),
      { code: 'INVALID_INPUT' },
    );
    assert.deepEqual(await target.harness.kernel.listDocuments(), []);
  } finally {
    source.harness.close();
    source.dispose();
    target.harness.close();
    target.dispose();
  }
});

test('repair removes only unreadable rows and unblocks directory writes', async () => {
  const { harness, dispose } = createHarness('IndexedDB');
  try {
    const storage = storageOf(harness);
    const tree = await harness.kernel.readTree();
    const healthy = await harness.kernel.createDocument({
      content: 'healthy',
      baseTreeRevision: tree.treeRevision,
      operationId: 'healthy',
    });
    const revision = (await harness.kernel.readTree()).treeRevision;
    const factory = harness.factory!;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open('cospace-review-prototype');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('documents', 'readwrite');
      const store = tx.objectStore('documents');
      for (const row of [
        { id: 'broken-one', body: 'one' },
        { id: 'broken-two', body: 'two' },
      ])
        store.add(row);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
    db.close();

    const changesBefore = harness.changes.length;
    await assert.rejects(
      async () =>
        harness.kernel.createDocument({
          content: 'blocked',
          baseTreeRevision: revision,
          operationId: 'blocked',
        }),
      { code: 'UNSUPPORTED_SCHEMA' },
    );
    const repaired = await storage.discardUnreadableDocuments();
    assert.deepEqual(repaired, { discarded: 2 });
    assert.equal(harness.changes.length, changesBefore + 1);
    assert.equal((await storage.inspectIntegrity()).documents, 0);
    assert.deepEqual(
      (await readRawStores(factory)).documents.map((row) => row.id),
      [healthy.id],
    );
    const nextRevision = (await harness.kernel.readTree()).treeRevision;
    await harness.kernel.createDocument({
      content: 'after repair',
      baseTreeRevision: nextRevision,
      operationId: 'after-repair',
    });
  } finally {
    harness.close();
    dispose();
  }
});

/** Add raw operation rows so a test can prove which replays a repair expires. */
async function seedOperations(
  harness: StorageHarness,
  rows: Record<string, unknown>[],
): Promise<void> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = harness.factory!.open('cospace-review-prototype');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('operations', 'readwrite');
      for (const row of rows) tx.objectStore('operations').add(row);
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
}

test('repair expires replay rows of the discarded documents in the same commit', async () => {
  const { harness, dispose } = createHarness('IndexedDB');
  try {
    const storage = storageOf(harness);
    const tree = await harness.kernel.readTree();
    const kept = await harness.kernel.createDocument({
      content: 'kept',
      baseTreeRevision: tree.treeRevision,
      operationId: 'op-kept',
    });
    const factory = harness.factory!;
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = factory.open('cospace-review-prototype');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction('documents', 'readwrite');
        for (const row of [
          { id: 'broken-one', body: 'one' },
          { id: 'broken-two', body: 'two' },
        ])
          tx.objectStore('documents').add(row);
        tx.oncomplete = () => resolve();
        tx.onabort = () => reject(tx.error);
      });
    } finally {
      db.close();
    }
    await seedOperations(harness, [
      {
        id: 'op-broken-indexed',
        documentId: 'broken-one',
        fingerprint: { algorithm: 'sha256', value: '0'.repeat(64), length: 1 },
        result: { id: 'broken-one', content: 'SECRET' },
      },
      {
        id: 'op-broken-legacy',
        fingerprint: JSON.stringify({
          operation: 'updateContent',
          input: { docId: 'broken-two', content: 'SECRET' },
        }),
        result: { id: 'broken-two' },
      },
      { id: 'op-unattributed', fingerprint: 'opaque', result: { value: 'kept' } },
    ]);

    assert.deepEqual(await storage.discardUnreadableDocuments(), { discarded: 2 });
    const raw = await readRawStores(factory);
    assert.deepEqual(
      raw.documents.map((row) => row.id),
      [kept.id],
    );
    const expired = raw.operations.filter((row) => row.expired === true);
    assert.deepEqual(expired.map((row) => row.id).sort(), [
      'op-broken-indexed',
      'op-broken-legacy',
    ]);
    for (const row of expired) assert.equal(Object.hasOwn(row, 'result'), false);
    const unattributed = raw.operations.find((row) => row.id === 'op-unattributed');
    assert.ok(unattributed);
    assert.equal(unattributed.expired, undefined);
    assert.ok(unattributed.result);

    // Unrelated operations still replay after the repair.
    await assert.rejects(
      async () =>
        harness.kernel.createDocument({
          content: 'different',
          baseTreeRevision: (await harness.kernel.readTree()).treeRevision,
          operationId: 'op-kept',
        }),
      { code: 'OPERATION_ID_CONFLICT' },
    );
    assert.equal((await harness.kernel.listDocuments()).length, 1);
  } finally {
    harness.close();
    dispose();
  }
});

test('a failed replay cleanup rolls the repair back and a retry finishes it', async (t) => {
  const { harness, dispose } = createHarness('IndexedDB');
  t.after(dispose);
  const factory = harness.factory!;
  const storage = storageOf(harness);
  await harness.kernel.readTree();
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = factory.open('cospace-review-prototype');
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction('documents', 'readwrite');
      tx.objectStore('documents').add({ id: 'broken', body: 'one' });
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
  await seedOperations(harness, [
    {
      id: 'op-broken',
      documentId: 'broken',
      fingerprint: { algorithm: 'sha256', value: '0'.repeat(64), length: 1 },
      result: { id: 'broken' },
    },
  ]);

  let failCleanup = true;
  const { put } = IDBObjectStore.prototype;
  t.mock.method(
    IDBObjectStore.prototype,
    'put',
    function (this: IDBObjectStore, value: unknown, key?: IDBValidKey) {
      if (failCleanup && this.name === 'operations')
        throw new Error('injected replay cleanup failure');
      return put.call(this, value, key);
    },
  );

  await assert.rejects(() => storage.discardUnreadableDocuments(), /injected replay cleanup/);
  let raw = await readRawStores(factory);
  assert.deepEqual(
    raw.documents.map((row) => row.id),
    ['broken'],
  );
  assert.equal(raw.operations.find((row) => row.id === 'op-broken')?.expired, undefined);

  failCleanup = false;
  assert.deepEqual(await storage.discardUnreadableDocuments(), { discarded: 1 });
  raw = await readRawStores(factory);
  assert.deepEqual(raw.documents, []);
  assert.equal(raw.operations.find((row) => row.id === 'op-broken')?.expired, true);
  harness.close();
});

test('deleting a document prunes its retained payload and leaves a tombstone', async () => {
  const { harness, dispose } = createHarness('IndexedDB');
  try {
    const storage = storageOf(harness);
    const tree = await harness.kernel.readTree();
    const document = await harness.kernel.createDocument({
      content: 'SECRET-BODY-MARKER',
      baseTreeRevision: tree.treeRevision,
      operationId: 'op-secret',
    });
    const revision = (await harness.kernel.readTree()).treeRevision;
    await harness.kernel.deleteDocument({
      docId: document.id,
      baseTreeRevision: revision,
      operationId: 'op-delete-secret',
    });

    const raw = await readRawStores(harness.factory!);
    const createRow = raw.operations.find((row) => row.id === 'op-secret');
    assert.ok(createRow);
    assert.equal(createRow.expired, true);
    assert.equal(Object.hasOwn(createRow, 'result'), false);
    assert.equal(typeof createRow.fingerprint, 'object');

    const text = await storage.exportBackupText();
    assert.equal(text.includes('SECRET-BODY-MARKER'), false);

    const next = (await harness.kernel.readTree()).treeRevision;
    await assert.rejects(
      async () =>
        harness.kernel.createDocument({
          content: 'another body',
          baseTreeRevision: next,
          operationId: 'op-secret',
        }),
      { code: 'OPERATION_EXPIRED' },
    );
    assert.deepEqual(await harness.kernel.listDocuments(), []);
  } finally {
    harness.close();
    dispose();
  }
});

test('pruning one document keeps the history of the others', async () => {
  const { harness, dispose } = createHarness('IndexedDB');
  try {
    const storage = storageOf(harness);
    let tree = await harness.kernel.readTree();
    const kept = await harness.kernel.createDocument({
      content: 'KEPT-BODY',
      baseTreeRevision: tree.treeRevision,
      operationId: 'op-kept',
    });
    tree = await harness.kernel.readTree();
    const removed = await harness.kernel.createDocument({
      content: 'REMOVED-BODY',
      baseTreeRevision: tree.treeRevision,
      operationId: 'op-removed',
    });
    tree = await harness.kernel.readTree();
    await harness.kernel.deleteDocument({
      docId: removed.id,
      baseTreeRevision: tree.treeRevision,
      operationId: 'op-delete-removed',
    });

    const raw = await readRawStores(harness.factory!);
    const keptRow = raw.operations.find((row) => row.id === 'op-kept');
    assert.ok(keptRow);
    assert.equal(keptRow.expired, undefined);
    assert.ok(keptRow.result);
    const text = await storage.exportBackupText();
    assert.equal(text.includes('KEPT-BODY'), true);
    assert.equal(text.includes('REMOVED-BODY'), false);
    assert.ok(await harness.kernel.readDocument(kept.id));
  } finally {
    harness.close();
    dispose();
  }
});

test('a profile above the single-file limit can still be exported in parts', async () => {
  const source = createHarness('IndexedDB', { backupByteLimit: 4096 });
  const target = createHarness('IndexedDB', { backupByteLimit: 4096 });
  try {
    await seedDocuments(source.harness, 6, 2048, 'chunked');
    const storage = storageOf(source.harness);
    await assert.rejects(() => storage.exportBackupText(), { code: 'RESULT_TOO_LARGE' });

    const { parts, manifest } = await storage.exportBackupChunks(1024);
    assert.ok(parts.length > 1, `expected several parts, got ${parts.length}`);
    for (const part of parts)
      assert.ok(new TextEncoder().encode(part).byteLength <= 1024, 'part exceeds its budget');
    assert.equal(manifest.parts, parts.length);
    assert.equal(manifest.documents, 6);
    assert.equal(manifest.files.length, parts.length);
    assert.equal(new Set(manifest.files.map((file) => file.name)).size, parts.length);
    const joined = parts.join('');
    assert.equal(manifest.totalBytes, new TextEncoder().encode(joined).byteLength);
    const digest = createHash('sha256').update(joined).digest('hex');
    assert.equal(manifest.sha256, digest);
    assert.equal(
      manifest.files[0]?.sha256,
      createHash('sha256')
        .update(parts[0] ?? '')
        .digest('hex'),
    );

    // Restoring parts uses the chunked ceiling, not the single-file one, and
    // rebuilds the same profile.
    const restored = await storageOf(target.harness).restoreBackupParts(parts);
    assert.equal(restored.documents, 6);
    assert.equal(restored.preserved, 0);
    const documents = await target.harness.kernel.listDocuments();
    assert.equal(documents.length, 6);
    assert.ok(documents.every((document) => document.content.startsWith('chunked-')));
  } finally {
    source.harness.close();
    source.dispose();
    target.harness.close();
    target.dispose();
  }
});

test('parts are plain slices, so a missing or reordered part is rejected', async () => {
  const source = createHarness('IndexedDB');
  const target = createHarness('IndexedDB');
  try {
    await seedDocuments(source.harness, 4, 1024, 'sliced');
    const { parts } = await storageOf(source.harness).exportBackupChunks(512);
    assert.ok(parts.length > 2);
    await assert.rejects(
      () => storageOf(target.harness).restoreBackupParts([parts[1] ?? '', parts[0] ?? '']),
      { code: 'INVALID_INPUT' },
    );
    await assert.rejects(() => storageOf(target.harness).restoreBackupParts(parts.slice(0, -1)), {
      code: 'INVALID_INPUT',
    });
    assert.deepEqual(await target.harness.kernel.listDocuments(), []);
  } finally {
    source.harness.close();
    source.dispose();
    target.harness.close();
    target.dispose();
  }
});

test('a full backup restores Unicode content through the single-file entry', async () => {
  const source = createHarness('IndexedDB');
  const target = createHarness('IndexedDB');
  try {
    const content = '中文 😀 \uFEFF café — line\nsecond line';
    const tree = await source.harness.kernel.readTree();
    const created = await source.harness.kernel.createDocument({
      content,
      baseTreeRevision: tree.treeRevision,
      operationId: 'unicode-document',
    });

    const restored = await storageOf(target.harness).restoreBackupText(
      await storageOf(source.harness).exportBackupText(),
    );
    assert.deepEqual(restored, { documents: 1, folders: 0, preserved: 0 });
    const documents = await target.harness.kernel.listDocuments();
    assert.equal(documents.length, 1);
    assert.equal(documents[0]?.id, created.id);
    assert.equal(documents[0]?.content, content);

    // The same profile can leave as parts and come back unchanged.
    const { parts, manifest } = await storageOf(source.harness).exportBackupChunks(1024);
    const partsTarget = createHarness('IndexedDB');
    try {
      await storageOf(partsTarget.harness).restoreBackupParts(parts, manifest);
      const partDocuments = await partsTarget.harness.kernel.listDocuments();
      assert.equal(partDocuments[0]?.content, content);
    } finally {
      partsTarget.harness.close();
      partsTarget.dispose();
    }
  } finally {
    source.harness.close();
    source.dispose();
    target.harness.close();
    target.dispose();
  }
});

test('a chunked restore verifies the manifest before writing anything', async () => {
  const source = createHarness('IndexedDB', { backupByteLimit: 4096 });
  try {
    await seedDocuments(source.harness, 6, 2048, 'verified');
    const storage = storageOf(source.harness);
    const { parts, manifest } = await storage.exportBackupChunks(1024);
    assert.ok(parts.length > 1);

    /** A fresh target proves a rejected restore wrote nothing. */
    const rejected = async (value: string[], meta: unknown, code: string) => {
      const target = createHarness('IndexedDB', { backupByteLimit: 4096 });
      try {
        await assert.rejects(() => storageOf(target.harness).restoreBackupParts(value, meta), {
          code,
        });
        assert.deepEqual(await target.harness.kernel.listDocuments(), []);
        assert.deepEqual(await storageOf(target.harness).inspectIntegrity(), {
          documents: 0,
          folders: 0,
          misplaced: 0,
        });
      } finally {
        target.harness.close();
        target.dispose();
      }
    };

    const last = parts.length - 1;
    // Whitespace keeps the archive valid JSON while changing its bytes.
    await rejected(
      parts.map((part, index) => (index === last ? `${part} ` : part)),
      manifest,
      'BACKUP_INTEGRITY',
    );
    await rejected(parts.slice(0, -1), manifest, 'BACKUP_INTEGRITY');
    await rejected([...parts, ''], manifest, 'BACKUP_INTEGRITY');
    await rejected(
      [parts[1] ?? '', parts[0] ?? '', ...parts.slice(2)],
      manifest,
      'BACKUP_INTEGRITY',
    );

    const wrongPartDigest = structuredClone(manifest);
    const [firstFile] = wrongPartDigest.files;
    assert.ok(firstFile);
    wrongPartDigest.files[0] = { ...firstFile, sha256: '0'.repeat(64) };
    await rejected(parts, wrongPartDigest, 'BACKUP_INTEGRITY');

    const wrongArchiveDigest = { ...structuredClone(manifest), sha256: '0'.repeat(64) };
    await rejected(parts, wrongArchiveDigest, 'BACKUP_INTEGRITY');

    await rejected(parts, { ...manifest, totalBytes: manifest.totalBytes + 1 }, 'BACKUP_INTEGRITY');

    // A legacy manifest without digests still verifies sizes and part count.
    const withoutDigests = structuredClone(manifest);
    withoutDigests.sha256 = null;
    for (const file of withoutDigests.files) file.sha256 = null;
    await rejected(parts.slice(0, -1), withoutDigests, 'BACKUP_INTEGRITY');

    // A manifest from another format is refused before any comparison.
    await rejected(parts, { ...manifest, formatVersion: 3 }, 'INVALID_INPUT');

    const target = createHarness('IndexedDB', { backupByteLimit: 4096 });
    try {
      const restored = await storageOf(target.harness).restoreBackupParts(parts, manifest);
      assert.equal(restored.documents, 6);
      assert.equal(restored.preserved, 0);
      const documents = await target.harness.kernel.listDocuments();
      assert.equal(documents.length, 6);
      assert.ok(documents.every((document) => document.content.startsWith('verified-')));
    } finally {
      target.harness.close();
      target.dispose();
    }
  } finally {
    source.harness.close();
    source.dispose();
  }
});

test('a backup without checksums restores into an empty profile and cannot overwrite existing data', async () => {
  const source = createHarness('IndexedDB');
  const target = createHarness('IndexedDB');
  try {
    await seedDocuments(source.harness, 1, 1024, 'restored');
    const { parts, manifest } = await storageOf(source.harness).exportBackupChunks(1024);
    const sizeOnlyManifest = {
      ...manifest,
      sha256: null,
      files: manifest.files.map((file) => ({ ...file, sha256: null })),
    };
    const targetStorage = storageOf(target.harness);
    assert.deepEqual(await targetStorage.restoreBackupParts(parts, sizeOnlyManifest), {
      documents: 1,
      folders: 0,
      preserved: 0,
    });
    await seedDocuments(target.harness, 1, 1024, 'existing');
    const before = JSON.parse(await targetStorage.exportBackupText()) as { stores: unknown };

    await assert.rejects(() => targetStorage.restoreBackupParts(parts, sizeOnlyManifest), {
      code: 'ALREADY_EXISTS',
    });
    const after = JSON.parse(await targetStorage.exportBackupText()) as { stores: unknown };
    assert.deepEqual(after.stores, before.stores);
  } finally {
    target.harness.close();
    target.dispose();
    source.harness.close();
    source.dispose();
  }
});
