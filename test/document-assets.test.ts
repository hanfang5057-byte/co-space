import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_IMAGE_ASSET_BYTES,
  createStoredImageAsset,
  decodeAssetBase64,
  decodeStoredImageAsset,
  encodeAssetBase64,
  imageAssetInfo,
  imageAssetReference,
  parseImageAssetReference,
  sniffImageMime,
} from '../packages/adapter-contract/src/index.ts';
import { imageFixtures } from './support/image-fixtures.ts';

test('image assets are recognised only from complete, decodable containers', () => {
  for (const [mimeType, fixture] of Object.entries(imageFixtures))
    assert.equal(sniffImageMime(fixture.bytes), mimeType);
  for (const fixture of Object.values(imageFixtures))
    assert.equal(
      sniffImageMime(fixture.bytes.subarray(0, Math.max(4, fixture.bytes.length - 4))),
      null,
    );
  assert.equal(sniffImageMime(new TextEncoder().encode('<svg></svg>')), null);
  assert.equal(sniffImageMime(new Uint8Array()), null);
});

test('image asset references are strict and round-trip', () => {
  assert.equal(
    imageAssetReference('AbCdEf0123456789', 'image/jpeg'),
    'assets/AbCdEf0123456789.jpg',
  );
  assert.equal(imageAssetReference('AbCdEf0123456789', 'image/png'), 'assets/AbCdEf0123456789.png');
  assert.deepEqual(parseImageAssetReference('assets/AbCdEf0123456789.webp'), {
    id: 'AbCdEf0123456789',
    mimeType: 'image/webp',
  });
  for (const value of [
    'https://example.test/a.png',
    'assets/../secret.png',
    'assets/short.png',
    'assets/AbCdEf0123456789.svg',
    'assets/AbCdEf0123456789.png?raw=1',
  ])
    assert.equal(parseImageAssetReference(value), null, value);
});

test('asset base64 round-trips binary bytes and rejects malformed data', () => {
  const bytes = new Uint8Array(4096);
  for (let index = 0; index < bytes.length; index++) bytes[index] = (index * 37 + 11) & 0xff;
  const encoded = encodeAssetBase64(bytes);
  assert.equal(encoded, Buffer.from(bytes).toString('base64'));
  assert.deepEqual(decodeAssetBase64(encoded), bytes);
  assert.deepEqual(
    decodeAssetBase64(imageFixtures['image/png'].base64),
    imageFixtures['image/png'].bytes,
  );
  assert.equal(decodeAssetBase64('not base64!'), null);
  assert.equal(decodeAssetBase64('abc'), null);
  assert.equal(MAX_IMAGE_ASSET_BYTES, 10 * 1024 * 1024);
});

test('stored image records validate bytes, dimensions and metadata together', () => {
  const fixture = imageFixtures['image/png'];
  const result = createStoredImageAsset({
    id: 'AbCdEf0123456789',
    docId: 'doc-1',
    name: '发布流程.png',
    dataBase64: fixture.base64,
    createdAt: '2026-12-24T10:00:00.000Z',
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.asset.mimeType, 'image/png');
  assert.equal(result.asset.name, '发布流程.png');
  assert.equal(result.asset.size, fixture.bytes.length);
  assert.equal(result.asset.docId, 'doc-1');
  const decoded = decodeStoredImageAsset(result.asset);
  assert.ok(decoded);
  assert.deepEqual(decoded.data, fixture.bytes);
  assert.equal(imageAssetInfo(result.asset).ref, 'assets/AbCdEf0123456789.png');

  assert.deepEqual(
    createStoredImageAsset({
      id: 'AbCdEf0123456789',
      docId: 'doc-1',
      dataBase64: encodeAssetBase64(fixture.bytes.subarray(0, 12)),
      createdAt: result.asset.createdAt,
    }),
    { ok: false, code: 'IMAGE_UNSUPPORTED' },
  );
  assert.deepEqual(
    createStoredImageAsset({
      id: 'AbCdEf0123456789',
      docId: 'doc-1',
      dataBase64: 'not-base64!',
      createdAt: result.asset.createdAt,
    }),
    { ok: false, code: 'IMAGE_INVALID' },
  );
  assert.equal(decodeStoredImageAsset({ ...result.asset, mimeType: 'image/jpeg' }), null);
  assert.equal(decodeStoredImageAsset({ ...result.asset, size: fixture.bytes.length - 1 }), null);
  assert.equal(decodeStoredImageAsset({ ...result.asset, id: 'bad' }), null);
  assert.equal(
    decodeStoredImageAsset({
      ...result.asset,
      base64: encodeAssetBase64(fixture.bytes.subarray(0, 20)),
    }),
    null,
  );
});

test('oversized image data is rejected before any decode work', () => {
  const result = createStoredImageAsset({
    id: 'AbCdEf0123456789',
    docId: 'doc-1',
    dataBase64: 'A'.repeat(Math.ceil((MAX_IMAGE_ASSET_BYTES + 1) / 3) * 4),
    createdAt: '2026-12-24T10:00:00.000Z',
  });
  assert.deepEqual(result, { ok: false, code: 'IMAGE_TOO_LARGE' });
});
