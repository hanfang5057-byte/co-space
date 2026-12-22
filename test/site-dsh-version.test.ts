import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchLatestDshVersion, parseLatestDshVersion } from '../apps/site/dsh-version.ts';

test('site DSH version parser accepts only stable registry payloads', () => {
  assert.equal(parseLatestDshVersion({ version: '0.3.7' }), '0.3.7');
  assert.equal(parseLatestDshVersion({ version: '1.0.0' }), '1.0.0');
  for (const payload of [
    null,
    undefined,
    '0.3.7',
    [],
    {},
    { version: 3 },
    { version: '0.3.7-rc.1' },
    { version: 'latest' },
    { version: 'v0.3.7' },
  ]) {
    assert.equal(parseLatestDshVersion(payload), null, JSON.stringify(payload));
  }
});

test('site DSH version lookup returns null on network or invalid payload failures', async () => {
  const ok = await fetchLatestDshVersion(
    async () => Response.json({ version: '0.8.2' }),
    'https://registry.test/latest',
  );
  assert.equal(ok, '0.8.2');
  const invalid = await fetchLatestDshVersion(
    async () => Response.json({ version: 'next' }),
    'https://registry.test/latest',
  );
  assert.equal(invalid, null);
  const missing = await fetchLatestDshVersion(
    async () => new Response('no', { status: 404 }),
    'https://registry.test/latest',
  );
  assert.equal(missing, null);
  const failed = await fetchLatestDshVersion(async () => {
    throw new Error('offline');
  }, 'https://registry.test/latest');
  assert.equal(failed, null);
  const disabled = await fetchLatestDshVersion(async () => Response.json({ version: '0.8.2' }), '');
  assert.equal(disabled, null);
});
