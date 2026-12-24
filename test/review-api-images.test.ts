import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './support/storage.ts';
import { dispatchReviewApi } from '../packages/host-api/src/review-api.ts';
import { encodeAssetBase64 } from '../packages/adapter-contract/src/index.ts';
import { imageFixtures } from './support/image-fixtures.ts';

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
