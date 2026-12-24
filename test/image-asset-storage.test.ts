import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, withBackends } from './support/storage.ts';
import {
  createStoredImageAsset,
  decodeStoredImageAsset,
  type StoredImageAsset,
} from '../packages/adapter-contract/src/index.ts';
import { imageFixtures } from './support/image-fixtures.ts';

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
    const asset = storedAsset();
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
  } finally {
    source.harness.close();
    source.dispose();
    target.harness.close();
    target.dispose();
  }
});
