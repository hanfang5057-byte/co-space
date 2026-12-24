import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './support/storage.ts';
import { dispatchReviewApi } from '../packages/host-api/src/review-api.ts';
import {
  createStoredImageAsset,
  decodeAssetBase64,
  decodeStoredImageAsset,
  encodeAssetBase64,
} from '../packages/adapter-contract/src/index.ts';
import { imageFixtures } from './support/image-fixtures.ts';
import { SqliteReviewStorage } from '../packages/storage-sqlite/src/review-storage.ts';
import { ReviewKernel } from '../packages/review-core/index.ts';
import { buildDocumentExport } from '../packages/review-ui/src/document-export.ts';
import { unzipSync } from 'fflate';

test('Review API validates, saves, and reads image assets for an existing document', async () => {
  const { harness, dispose } = createHarness('SQLite');
  try {
    const doc = await harness.kernel.createDocument({
      content: '# Images',
      operationId: 'create-doc',
    });
    const context = { assets: harness.storage.assets };
    const png = imageFixtures['image/png'];
    const saved = await dispatchReviewApi(
      harness.kernel,
      'saveImageAsset',
      { docId: doc.id, name: '截图.png', dataBase64: png.base64 },
      context,
    );
    assert.equal(saved.mimeType, 'image/png');
    assert.equal(saved.ref, `assets/${saved.id}.png`);
    assert.equal(saved.name, '截图.png');
    const read = await dispatchReviewApi(
      harness.kernel,
      'readImageAsset',
      { id: saved.id },
      context,
    );
    assert.equal(read?.base64, png.base64);
    assert.deepEqual(
      await dispatchReviewApi(
        harness.kernel,
        'readImageAsset',
        { id: 'Missing0000000000' },
        context,
      ),
      null,
    );
  } finally {
    harness.close();
    dispose();
  }
});

test('image writes require a live document and complete decodable bytes', async () => {
  const { harness, dispose } = createHarness('SQLite');
  try {
    const doc = await harness.kernel.createDocument({
      content: '# Images',
      operationId: 'create-doc',
    });
    const context = { assets: harness.storage.assets };
    const png = imageFixtures['image/png'];
    await assert.rejects(
      () =>
        dispatchReviewApi(
          harness.kernel,
          'saveImageAsset',
          {
            docId: 'MissingDocument000',
            name: 'x.png',
            dataBase64: png.base64,
          },
          context,
        ),
      (error: unknown) => (error as { code?: string }).code === 'DOCUMENT_NOT_FOUND',
    );
    await assert.rejects(
      () =>
        dispatchReviewApi(
          harness.kernel,
          'saveImageAsset',
          {
            docId: doc.id,
            name: 'x.png',
            dataBase64: encodeAssetBase64(png.bytes.subarray(0, 24)),
          },
          context,
        ),
      (error: unknown) => (error as { code?: string }).code === 'IMAGE_UNSUPPORTED',
    );
    await assert.rejects(
      () =>
        dispatchReviewApi(
          harness.kernel,
          'saveImageAsset',
          { docId: doc.id, name: 'x.png', dataBase64: 'not-base64!' },
          context,
        ),
      (error: unknown) => (error as { code?: string }).code === 'IMAGE_INVALID',
    );
    await assert.rejects(
      () =>
        dispatchReviewApi(harness.kernel, 'saveImageAsset', {
          docId: doc.id,
          name: 'x.png',
          dataBase64: png.base64,
        }),
      (error: unknown) => (error as { code?: string }).code === 'UNSUPPORTED_SCHEMA',
    );
    assert.equal((await harness.storage.assets?.listAssets())?.length ?? 0, 0);
  } finally {
    harness.close();
    dispose();
  }
});

test('deleting a document keeps its image resources and corrupt records fail closed', async () => {
  const { harness, dispose } = createHarness('SQLite');
  try {
    const doc = await harness.kernel.createDocument({
      content: '# A',
      operationId: 'create-a',
    });
    const context = { assets: harness.storage.assets };
    const saved = await dispatchReviewApi(
      harness.kernel,
      'saveImageAsset',
      {
        docId: doc.id,
        name: 'shared.png',
        dataBase64: imageFixtures['image/png'].base64,
      },
      context,
    );
    const tree = await harness.kernel.readTree();
    await dispatchReviewApi(harness.kernel, 'deleteDocument', {
      docId: doc.id,
      baseTreeRevision: tree.treeRevision,
      operationId: 'delete-a',
    });
    const kept = await dispatchReviewApi(
      harness.kernel,
      'readImageAsset',
      { id: saved.id },
      context,
    );
    assert.equal(kept?.base64, imageFixtures['image/png'].base64);

    const raw = await harness.storage.assets?.getAsset(saved.id);
    assert.ok(raw);
    if (!raw) return;
    await harness.storage.assets?.putAsset({
      ...raw,
      base64: encodeAssetBase64(new Uint8Array([1, 2, 3])),
    });
    await assert.rejects(
      () => dispatchReviewApi(harness.kernel, 'readImageAsset', { id: saved.id }, context),
      (error: unknown) => (error as { code?: string }).code === 'UNSUPPORTED_SCHEMA',
    );
  } finally {
    harness.close();
    dispose();
  }
});

test('reading an asset rejects a valid payload stored under another asset ID', async () => {
  const { harness, dispose } = createHarness('SQLite');
  try {
    const created = createStoredImageAsset({
      id: 'AbCdEf0123456789',
      docId: 'doc-1',
      name: 'valid.png',
      dataBase64: imageFixtures['image/png'].base64,
      createdAt: '2026-12-24T10:00:00.000Z',
    });
    assert.equal(created.ok, true);
    if (!created.ok) return;
    const mismatched = { ...created.asset, id: 'ZyXwVu9876543210' };
    const context = {
      assets: {
        putAsset() {},
        getAsset() {
          return mismatched;
        },
        listAssets() {
          return [mismatched];
        },
        deleteAssets() {},
      },
    };
    await assert.rejects(
      () =>
        dispatchReviewApi(harness.kernel, 'readImageAsset', { id: 'AbCdEf0123456789' }, context),
      (error: unknown) => (error as { code?: string }).code === 'UNSUPPORTED_SCHEMA',
    );
  } finally {
    harness.close();
    dispose();
  }
});

test('a real SQLite profile reopens a document reference and exports its image bytes', async () => {
  const { harness, dispose } = createHarness('SQLite');
  let reopened: SqliteReviewStorage | null = null;
  let originalClosed = false;
  try {
    const doc = await harness.kernel.createDocument({
      content: '# Image profile',
      operationId: 'create-profile-image-doc',
    });
    const saved = await dispatchReviewApi(
      harness.kernel,
      'saveImageAsset',
      {
        docId: doc.id,
        name: 'profile.png',
        dataBase64: imageFixtures['image/png'].base64,
      },
      { assets: harness.storage.assets },
    );
    const updated = await dispatchReviewApi(harness.kernel, 'updateDocument', {
      docId: doc.id,
      baseVersion: doc.version,
      content: `# Image profile\n\n![发布流程](${saved.ref})`,
      operationId: 'edit-profile-image-doc',
    });
    assert.ok(updated.content.includes(saved.ref));
    harness.close();
    originalClosed = true;

    reopened = new SqliteReviewStorage(harness.databasePath!);
    const kernel = new ReviewKernel(reopened);
    const reopenedDoc = await kernel.readReviewDocument(doc.id);
    assert.ok(reopenedDoc);
    assert.ok(reopenedDoc.content.includes(saved.ref));
    const reopenedImage = await dispatchReviewApi(
      kernel,
      'readImageAsset',
      { id: saved.id },
      { assets: reopened.assets },
    );
    const reopenedBytes = decodeAssetBase64(reopenedImage?.base64 ?? '');
    assert.deepEqual(reopenedBytes, imageFixtures['image/png'].bytes);
    const exported = await buildDocumentExport({
      title: reopenedDoc.title,
      content: reopenedDoc.content,
      format: 'docx',
      readImage: async (id) => {
        const stored = decodeStoredImageAsset(await reopened!.assets.getAsset(id));
        return stored ? { bytes: stored.data, mimeType: stored.mimeType } : null;
      },
    });
    const media = Object.entries(unzipSync(exported.bytes)).find(([name]) =>
      name.startsWith('word/media/'),
    );
    assert.deepEqual(media?.[1], imageFixtures['image/png'].bytes);
  } finally {
    if (reopened) reopened.close();
    else if (!originalClosed) harness.close();
    dispose();
  }
});
