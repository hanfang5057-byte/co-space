import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

test('client bundle uses the host React runtime and ships no React copy', async () => {
  const manifest = JSON.parse(
    await readFile(new URL('../adapters/dsh/package.json', import.meta.url), 'utf8'),
  );
  for (const section of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    assert.equal(manifest[section]?.react, undefined, `${section}.react must not be installed`);
    assert.equal(
      manifest[section]?.['react-dom'],
      undefined,
      `${section}.react-dom must not be installed`,
    );
  }
  // The host ships React; declaring it as a peer is how that expectation travels
  // with the package instead of living only in this test.
  assert.equal(
    typeof manifest.peerDependencies?.react,
    'string',
    'react must be declared as a peer',
  );
  assert.equal(
    manifest.peerDependencies?.['react-dom'],
    undefined,
    'the DSH client does not use react-dom',
  );
  const source = await readFile(
    new URL('../adapters/dsh/client/index.tsx', import.meta.url),
    'utf8',
  );
  // The DSH UI runs in the host process and exposes no daemon-management API.
  assert.doesNotMatch(source, /runtime\.localService\.manage/);
  const bundle = await readFile(new URL('../adapters/dsh/client.js', import.meta.url), 'utf8');
  // The module-loader id is the package name the Host resolves; keep them equal.
  assert.match(
    bundle,
    new RegExp(`load\\(\\{id:'${manifest.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`),
  );
  // The module-loader `require` is the host module table; both entries must stay external.
  assert.match(bundle, /require\(["']react["']\)/);
  assert.match(bundle, /require\(["']react\/jsx-runtime["']\)/);
  assert.doesNotMatch(bundle, /react-dom/);
});
