import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './support/storage.ts';
import { dispatchReviewApi } from '../packages/host-api/src/review-api.ts';
import { encodeAssetBase64 } from '../packages/review-core/index.ts';

const png = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

test('Review API saves, reads, and imports local image assets', async () => {
  const { harness, dispose } = createHarness('SQLite');
  try {
    const saved = await dispatchReviewApi(harness.kernel, 'saveImageAsset', {
      docId: 'doc-1',
      name: '截图.png',
      dataBase64: encodeAssetBase64(png),
    });
    assert.equal(saved.mimeType, 'image/png');
    assert.equal(saved.ref, `assets/${saved.id}.png`);
    assert.equal(saved.name, '截图.png');
    const read = await dispatchReviewApi(harness.kernel, 'readImageAsset', { id: saved.id });
    assert.equal(read?.base64, encodeAssetBase64(png));
    assert.equal(
      await dispatchReviewApi(harness.kernel, 'readImageAsset', { id: 'Missing0000000000' }),
      null,
    );

    const imported = await dispatchReviewApi(
      harness.kernel,
      'importImageAsset',
      { url: 'https://images.example.test/copy' },
      { fetchImageAsset: async (url) => ({ bytes: png, name: `${new URL(url).hostname}.png` }) },
    );
    assert.equal(imported.ref, `assets/${imported.id}.png`);
    assert.equal(imported.name, 'images.example.test.png');

    await assert.rejects(
      () =>
        dispatchReviewApi(
          harness.kernel,
          'importImageAsset',
          { url: 'https://images.example.test/login' },
          { fetchImageAsset: async () => Promise.reject(new Error('private upstream')) },
        ),
      (error: unknown) =>
        (error as { code?: string }).code === 'IMAGE_FETCH_FAILED' &&
        !String((error as Error).message).includes('private upstream'),
    );
    assert.equal((await harness.kernel.listImageAssets()).length, 2);
  } finally {
    harness.close();
    dispose();
  }
});

test('deleting a document removes its unreferenced images but keeps shared ones', async () => {
  const { harness, dispose } = createHarness('SQLite');
  try {
    const first = await harness.kernel.createDocument({
      content: '# A',
      operationId: 'create-a',
    });
    const second = await harness.kernel.createDocument({
      content: '# B',
      operationId: 'create-b',
    });
    const shared = await harness.kernel.saveImageAsset({
      docId: first.id,
      name: 'shared.png',
      dataBase64: encodeAssetBase64(png),
    });
    const orphan = await harness.kernel.saveImageAsset({
      docId: first.id,
      name: 'orphan.png',
      dataBase64: encodeAssetBase64(png),
    });
    await harness.kernel.updateContent({
      docId: first.id,
      baseVersion: first.version,
      content: `# A\n\n![](${shared.ref})`,
      operationId: 'edit-a',
    });
    await harness.kernel.updateContent({
      docId: second.id,
      baseVersion: second.version,
      content: `# B\n\n![](${shared.ref})`,
      operationId: 'edit-b',
    });
    const tree = await harness.kernel.readTree();
    await dispatchReviewApi(harness.kernel, 'deleteDocument', {
      docId: first.id,
      baseTreeRevision: tree.treeRevision,
      operationId: 'delete-a',
    });
    assert.equal(await harness.kernel.readImageAsset(orphan.id), null);
    assert.notEqual(await harness.kernel.readImageAsset(shared.id), null);
  } finally {
    harness.close();
    dispose();
  }
});
