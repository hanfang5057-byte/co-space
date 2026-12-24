import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fetchRemoteImageAsset, isUnsafeImageHost } from '../packages/host-api/src/remote-image.ts';

const png = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

test('remote image import refuses local and private destinations', () => {
  for (const host of [
    'localhost',
    '127.0.0.1',
    '10.1.2.3',
    '169.254.169.254',
    '192.168.1.8',
    '172.20.0.4',
    '[::1]',
    'service.local',
    'printer',
  ])
    assert.equal(isUnsafeImageHost(host), true, host);
  for (const host of ['images.example.com', 'cdn.example.org', '93.184.216.34'])
    assert.equal(isUnsafeImageHost(host), false, host);
});

test('remote image import validates bytes, redirects, and bounded responses', async () => {
  let called = '';
  const good = await fetchRemoteImageAsset(
    'https://images.example.test/path/release%20flow.png?x=1',
    {
      fetch: async (input) => {
        called = String(input);
        return new Response(png, {
          status: 200,
          headers: { 'content-type': 'image/png', 'content-length': String(png.length) },
        });
      },
    },
  );
  assert.equal(called, 'https://images.example.test/path/release%20flow.png?x=1');
  assert.deepEqual(good.bytes, png);
  assert.equal(good.name, 'release flow.png');
  await assert.rejects(
    () =>
      fetchRemoteImageAsset('http://127.0.0.1/image.png', {
        fetch: async () => {
          throw new Error('must not fetch');
        },
      }),
    (error: unknown) => (error as { code?: string }).code === 'INVALID_INPUT',
  );
  await assert.rejects(
    () =>
      fetchRemoteImageAsset('https://images.example.test/large', {
        fetch: async () =>
          new Response(png, {
            status: 200,
            headers: { 'content-type': 'image/png', 'content-length': String(999999999) },
          }),
      }),
    (error: unknown) => (error as { code?: string }).code === 'IMAGE_TOO_LARGE',
  );
  await assert.rejects(
    () =>
      fetchRemoteImageAsset('https://images.example.test/redirect', {
        fetch: async (input) => {
          const url = String(input);
          if (url.endsWith('/redirect'))
            return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/a' } });
          throw new Error('must not fetch private redirect target');
        },
      }),
    (error: unknown) => (error as { code?: string }).code === 'INVALID_INPUT',
  );
});
