import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderStableSite, validateStableSite } from '../scripts/site-install-policy.mts';
import { SURFACES } from '../scripts/sync-install-commands.mts';

test('Pages pins the stable DSH plugin version', async () => {
  const source = await readFile('apps/site/Site.tsx', 'utf8');
  const rendered = renderStableSite(source, '0.2.8');
  assert.equal(validateStableSite(rendered), '0.2.8');
  assert.doesNotMatch(rendered, /agent-co-space/);
  assert.equal(SURFACES.includes('apps/site/index.html'), false);
});

test('Pages rejects prerelease and floating DSH versions', () => {
  const source = '<code>dsh plugin add dsh-plugin-space@0.2.5</code>';
  assert.throws(() => renderStableSite(source, '0.2.8-rc.1'));
  assert.throws(() => validateStableSite(source.replace('0.2.5', 'rc')));
});

test('the build resolves the published version by default', async () => {
  const build = await readFile('scripts/build-site.mts', 'utf8');
  assert.match(build, /async function resolveDshVersion/);
  assert.match(build, /npmLatest\('dsh-plugin-space'\)/);
  // The old flow only consulted npm when `--registry-latest` was passed, which
  // let a plain deploy publish the stale checked-in literal.
  assert.doesNotMatch(build, /useRegistryLatest/);
});

test('the site publishes paired Chinese and English pages', async () => {
  const [zh, en] = await Promise.all([
    readFile('apps/site/index.html', 'utf8'),
    readFile('apps/site/en.html', 'utf8'),
  ]);
  assert.match(zh, /<html lang="zh-CN">/);
  assert.match(en, /<html lang="en">/);
  assert.match(zh, /hreflang="en" href="https:\/\/cospace\.hakov\.cn\/en\/"/);
  assert.match(en, /hreflang="zh-CN" href="https:\/\/cospace\.hakov\.cn\/"/);
  assert.match(zh, /extension-workbench-zh\.png/);
  assert.match(en, /extension-workbench-en\.png/);
  assert.doesNotMatch(`${zh}${en}`, /preview-desktop/);
});
