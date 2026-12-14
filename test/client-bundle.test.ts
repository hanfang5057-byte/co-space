import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  REQUIRED_CLIENT_SELECTORS,
  clientCssProblems,
  readClientCss,
  requireClientCss,
} from '../scripts/lib/client-css.mts';

/** One client bundle in the shape `scripts/build-client.mts` writes. */
function syntheticBundle(css: string | null): string {
  const constant = css === null ? '' : `const __COSPACE_CSS__=${JSON.stringify(css)};`;
  return `window.__ModuleLoader__.load({id:'dsh-plugin-space',factory(require){${constant}const module={exports:{}};return module.exports;}});`;
}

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

test('a bundle without the stylesheet constant fails the check', () => {
  const bundle = syntheticBundle(null);
  assert.equal(readClientCss(bundle), null);
  assert.deepEqual(clientCssProblems(bundle), ['no __COSPACE_CSS__ string literal']);
});

test('an empty stylesheet fails the check instead of shipping no styles', () => {
  for (const css of ['', '   \n\t ']) {
    assert.deepEqual(clientCssProblems(syntheticBundle(css)), ['__COSPACE_CSS__ is empty']);
  }
});

test('a stylesheet without a root selector fails the check', () => {
  assert.deepEqual(clientCssProblems(syntheticBundle('.cospace-theme{color:red}')), [
    'missing selector .space-app',
  ]);
  assert.deepEqual(clientCssProblems(syntheticBundle('body{margin:0}')), [
    'missing selector .cospace-theme',
    'missing selector .space-app',
  ]);
});

test('the build refuses a client entry that produced no CSS', () => {
  const entry = 'adapters/dsh/client/index.tsx';
  for (const css of [undefined, '', '  ']) {
    assert.throws(
      () => requireClientCss(css, entry),
      (error: Error) =>
        error.message.includes(entry) &&
        error.message.includes('esbuild produced no stylesheet output'),
    );
  }
  assert.equal(requireClientCss('.cospace-theme{}', entry), '.cospace-theme{}');
});

test('the checked-in client bundle ships a usable stylesheet', async () => {
  const bundle = await readFile(new URL('../adapters/dsh/client.js', import.meta.url), 'utf8');
  assert.deepEqual(clientCssProblems(bundle), []);
  const css = readClientCss(bundle) ?? '';
  for (const selector of REQUIRED_CLIENT_SELECTORS) {
    assert.ok(css.includes(selector), `the bundled stylesheet must keep ${selector}`);
  }
});
