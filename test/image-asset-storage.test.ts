import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, withBackends } from './support/storage.ts';
import {
  createStoredImageAsset,
  decodeStoredImageAsset,
  type StoredImageAsset,
} from '../packages/adapter-contract/src/index.ts';
import { imageFixtures } from './support/image-fixtures.ts';
import { BACKUP_DATABASE_VERSION, validateBackup } from '../packages/storage-indexeddb/backup.ts';
import { buildDocumentExport } from '../packages/review-ui/src/document-export.ts';
import { unzipSync } from 'fflate';

function storedAsset(overrides: Partial<StoredImageAsset> = {}): StoredImageAsset {
  const created = createStoredImageAsset({
    id: 'AbCdEf0123456789',
    docId: 'doc-1',
    name: '发布流程.png',
    dataBase64: imageFixtures['image/png'].base64,
    createdAt: '2026-12-24T10:00:00.000Z',
  });
  assert.equal(created.ok, true);
  if (!created.ok) throw new Error('fixture must create an asset');
  return { ...created.asset, ...overrides };
}

withBackends('image assets persist by ID without disturbing text review state', async (harness) => {
  const assets = harness.storage.assets;
  assert.ok(assets, 'backend must expose an asset store');
  const asset = storedAsset();
  await assets.putAsset(asset);

  const record = decodeStoredImageAsset(await assets.getAsset(asset.id));
  assert.ok(record);
  assert.deepEqual(record.data, imageFixtures['image/png'].bytes);
  assert.equal(record.name, '发布流程.png');
  assert.equal(record.docId, 'doc-1');

  const listed = await assets.listAssets();
  assert.deepEqual(
    listed.map((item) => item.id),
    [asset.id],
  );
  await assets.deleteAssets([asset.id]);
  assert.equal(await assets.getAsset(asset.id), null);
});

test('browser profile backup preserves valid image bytes', async () => {
  const source = createHarness('IndexedDB');
  const target = createHarness('IndexedDB');
  try {
    const imageId = 'AbCdEf0123456789';
    const doc = await source.harness.kernel.createDocument({
      content: `# 图像\n\n![发布流程](assets/${imageId}.png)`,
      operationId: 'create-image-doc',
    });
    const asset = storedAsset({ id: imageId, docId: doc.id });
    await source.harness.storage.assets?.putAsset(asset);
    const backup = await (
      source.harness
        .storage as import('../packages/storage-indexeddb/index.ts').IndexedDbReviewStorage
    ).exportBackupText();
    assert.match(backup, /asset:/);
    await (
      target.harness
        .storage as import('../packages/storage-indexeddb/index.ts').IndexedDbReviewStorage
    ).restoreBackupText(backup);
    const record = decodeStoredImageAsset(await target.harness.storage.assets?.getAsset(asset.id));
    assert.ok(record);
    assert.deepEqual(record.data, imageFixtures['image/png'].bytes);
    const restored = await target.harness.kernel.readReviewDocument(doc.id);
    assert.ok(restored);
    assert.ok(restored.content.includes(`assets/${asset.id}.png`));
    const exported = await buildDocumentExport({
      title: restored.title,
      content: restored.content,
      format: 'md',
      readImage: async (id) => {
        assert.equal(id, asset.id);
        const stored = decodeStoredImageAsset(
          await target.harness.storage.assets?.getAsset(asset.id),
        );
        return stored ? { bytes: stored.data, mimeType: stored.mimeType } : null;
      },
    });
    assert.equal(exported.name, `${restored.title}.zip`);
    const files = unzipSync(exported.bytes);
    assert.deepEqual(files[`assets/${asset.id}.png`], imageFixtures['image/png'].bytes);
  } finally {
    source.harness.close();
    source.dispose();
    target.harness.close();
    target.dispose();
  }
});

test('chunked browser profile restore preserves the document reference and image bytes', async () => {
  const source = createHarness('IndexedDB');
  const target = createHarness('IndexedDB');
  try {
    const imageId = 'AbCdEf0123456789';
    const doc = await source.harness.kernel.createDocument({
      content: `# 图像\n\n![发布流程](assets/${imageId}.png)`,
      operationId: 'create-image-doc',
    });
    const asset = storedAsset({ id: imageId, docId: doc.id });
    await source.harness.storage.assets?.putAsset(asset);
    const storage = source.harness
      .storage as import('../packages/storage-indexeddb/index.ts').IndexedDbReviewStorage;
    const { parts, manifest } = await storage.exportBackupChunks(1024);
    assert.ok(parts.length > 1);
    const targetStorage = target.harness
      .storage as import('../packages/storage-indexeddb/index.ts').IndexedDbReviewStorage;
    const result = await targetStorage.restoreBackupParts(parts, manifest);
    assert.equal(result.documents, 1);
    const restored = await target.harness.kernel.readReviewDocument(doc.id);
    assert.ok(restored?.content.includes(`assets/${asset.id}.png`));
    const record = decodeStoredImageAsset(await target.harness.storage.assets?.getAsset(asset.id));
    assert.deepEqual(record?.data, imageFixtures['image/png'].bytes);
  } finally {
    source.harness.close();
    source.dispose();
    target.harness.close();
    target.dispose();
  }
});

test('backup asset validation binds payload identity and decoded bytes to the meta key', () => {
  const asset = storedAsset();
  const key = `asset:${asset.id}`;
  const validator = (candidateKey: string, value: unknown) => {
    const decoded = decodeStoredImageAsset(value);
    return decoded !== null && candidateKey === `asset:${decoded.id}`;
  };
  const backup = (meta: unknown[]) => ({
    format: 'cospace-browser-backup',
    formatVersion: 1,
    databaseVersion: BACKUP_DATABASE_VERSION,
    exportedAt: '2026-12-24T10:00:00.000Z',
    stores: {
      documents: [],
      folders: [],
      meta,
      operations: [],
    },
  });
  assert.equal(
    validateBackup(backup([{ key, value: asset }]), BACKUP_DATABASE_VERSION, validator).preserved,
    0,
  );
  assert.throws(
    () =>
      validateBackup(
        backup([{ key: 'asset:Other000000000000', value: asset }]),
        BACKUP_DATABASE_VERSION,
        validator,
      ),
    (error: unknown) => (error as { code?: string }).code === 'INVALID_INPUT',
  );
  assert.throws(
    () =>
      validateBackup(
        backup([
          {
            key,
            value: {
              ...asset,
              base64: imageFixtures['image/jpeg'].base64,
              size: imageFixtures['image/jpeg'].bytes.length,
            },
          },
        ]),
        BACKUP_DATABASE_VERSION,
        validator,
      ),
    (error: unknown) => (error as { code?: string }).code === 'INVALID_INPUT',
  );
});

test('restore verifies image decodability before writing any record', async () => {
  const source = createHarness('IndexedDB');
  const target = createHarness('IndexedDB', { verifyAsset: async () => false });
  try {
    const asset = storedAsset();
    await source.harness.storage.assets?.putAsset(asset);
    const backup = await (
      source.harness
        .storage as import('../packages/storage-indexeddb/index.ts').IndexedDbReviewStorage
    ).exportBackupText();
    await assert.rejects(
      () =>
        (
          target.harness
            .storage as import('../packages/storage-indexeddb/index.ts').IndexedDbReviewStorage
        ).restoreBackupText(backup),
      (error: unknown) => (error as { code?: string }).code === 'INVALID_INPUT',
    );
    assert.equal(await target.harness.storage.assets?.getAsset(asset.id), null);
  } finally {
    source.harness.close();
    source.dispose();
    target.harness.close();
    target.dispose();
  }
});
