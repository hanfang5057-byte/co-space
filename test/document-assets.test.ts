import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MAX_IMAGE_ASSET_BYTES,
  decodeAssetBase64,
  encodeAssetBase64,
  imageAssetReference,
  parseImageAssetReference,
  sniffImageMime,
} from '../packages/review-core/index.ts';
import {
  decodeAssetBase64 as decodeContractBase64,
  encodeAssetBase64 as encodeContractBase64,
  parseImageAssetReference as parseContractReference,
} from '../packages/adapter-contract/src/index.ts';

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
const GIF = new TextEncoder().encode('GIF89a');
const WEBP = new TextEncoder().encode('RIFF0000WEBP');

test('image assets are recognised by bytes rather than by a supplied label', () => {
  assert.equal(sniffImageMime(PNG), 'image/png');
  assert.equal(sniffImageMime(JPEG), 'image/jpeg');
  assert.equal(sniffImageMime(GIF), 'image/gif');
  assert.equal(sniffImageMime(WEBP), 'image/webp');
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
  assert.equal(decodeAssetBase64('not base64!'), null);
  assert.equal(decodeAssetBase64('abc'), null);
  assert.equal(MAX_IMAGE_ASSET_BYTES, 10 * 1024 * 1024);
});

test('the host-neutral UI codec stays identical to the persisted asset format', () => {
  const bytes = new Uint8Array([0, 1, 2, 253, 254, 255]);
  assert.equal(encodeContractBase64(bytes), encodeAssetBase64(bytes));
  assert.deepEqual(decodeContractBase64(encodeAssetBase64(bytes)), bytes);
  assert.equal(decodeContractBase64('bad!'), null);
  assert.deepEqual(parseContractReference('assets/AbCdEf0123456789.jpg'), {
    id: 'AbCdEf0123456789',
    mimeType: 'image/jpeg',
  });
  assert.equal(parseContractReference('assets/AbCdEf0123456789.svg'), null);
});
