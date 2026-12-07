import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderStableSite, validateStableSite } from '../scripts/site-install-policy.mts';
import { SURFACES } from '../scripts/sync-install-commands.mts';

test('Pages pins the stable DSH plugin version', async () => {
  const source = await readFile('apps/site/index.html', 'utf8');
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
