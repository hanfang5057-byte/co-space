import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, withBackends } from './support/storage.ts';
import {
  decodeAssetBase64,
  encodeAssetBase64,
  MAX_IMAGE_ASSET_BYTES,
} from '../packages/review-core/index.ts';
import type { StoredImageAsset } from '../packages/review-core/index.ts';

const png = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);
const pngBase64 = encodeAssetBase64(png);

withBackends('image assets persist by ID without disturbing text review state', async (harness) => {
  const assets = harness.storage.assets;
  assert.ok(assets, 'backend must expose an asset store');
  const info = await harness.kernel.saveImageAsset({
    docId: 'doc-1',
    name: '发布流程.png',
    dataBase64: pngBase64,
  });
  assert.equal(info.mimeType, 'image/png');
  assert.equal(info.docId, 'doc-1');
  assert.equal(info.size, png.length);
  assert.equal(info.ref, `assets/${info.id}.png`);
  const record = await assets.getAsset(info.id);
  assert.ok(record);
  assert.deepEqual(decodeAssetBase64(record.base64), png);
  assert.equal(record.name, '发布流程.png');

  const listed = await assets.listAssets();
  assert.deepEqual(
    listed.map((item) => item.id),
    [info.id],
  );
  const loaded = await harness.kernel.readImageAsset(info.id);
  assert.equal(loaded?.id, info.id);
  assert.equal(loaded?.base64, pngBase64);
  assert.equal(loaded?.ref, info.ref);

  await harness.kernel.deleteImageAssets([info.id]);
  assert.equal(await assets.getAsset(info.id), null);
  assert.equal(await harness.kernel.readImageAsset(info.id), null);
});

test('asset validation rejects malformed or unsupported bytes', async () => {
  const { harness, dispose } = createHarness('SQLite');
  try {
    await assert.rejects(
      () =>
        harness.kernel.saveImageAsset({
          name: 'x',
          dataBase64: encodeAssetBase64(new TextEncoder().encode('<svg/>')),
        }),
      (error: unknown) => (error as { code?: string }).code === 'IMAGE_UNSUPPORTED',
    );
    await assert.rejects(
      () => harness.kernel.saveImageAsset({ name: 'x', dataBase64: 'not-base64!' }),
      (error: unknown) => (error as { code?: string }).code === 'IMAGE_INVALID',
    );
    const huge = new Uint8Array(MAX_IMAGE_ASSET_BYTES + 1);
    huge.set(png);
    await assert.rejects(
      () =>
        harness.kernel.saveImageAsset({
          name: 'large.png',
          dataBase64: encodeAssetBase64(huge),
        }),
      (error: unknown) => (error as { code?: string }).code === 'IMAGE_TOO_LARGE',
    );
  } finally {
    harness.close();
    dispose();
  }
});

test('browser profile backup preserves image bytes', async () => {
  const source = createHarness('IndexedDB');
  const target = createHarness('IndexedDB');
  try {
    const saved = await source.harness.kernel.saveImageAsset({
      name: '截图',
      dataBase64: pngBase64,
    });
    const backup = await (
      source.harness
        .storage as import('../packages/storage-indexeddb/index.ts').IndexedDbReviewStorage
    ).exportBackupText();
    assert.match(backup, /asset:/);
    await (
      target.harness
        .storage as import('../packages/storage-indexeddb/index.ts').IndexedDbReviewStorage
    ).restoreBackupText(backup);
    const loaded = await target.harness.kernel.readImageAsset(saved.id);
    assert.equal(loaded?.base64, pngBase64);
    const record: StoredImageAsset | null =
      (await target.harness.storage.assets?.getAsset(saved.id)) ?? null;
    assert.equal(record?.mimeType, 'image/png');
  } finally {
    source.harness.close();
    source.dispose();
    target.harness.close();
    target.dispose();
  }
});
