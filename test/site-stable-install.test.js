import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { renderStableSite, validateStableSite } from '../scripts/site-install-policy.mjs';
import { SURFACES } from '../scripts/sync-install-commands.mjs';

test('Pages installs Local Server latest and pins the DSH version behind latest', async () => {
  const source = await readFile('apps/site/index.html', 'utf8');
  const rendered = renderStableSite(source, '0.2.8');
  assert.equal(validateStableSite(rendered), '0.2.8');
  assert.match(rendered, /agent-co-space@latest install --agent workbuddy/);
  assert.doesNotMatch(rendered, /agent-co-space@rc|dsh-plugin-space@0\.2\.6-rc/);
  assert.equal(SURFACES.includes('apps/site/index.html'), false);
});

test('Pages rejects prerelease and floating DSH versions', () => {
  const source = '<code>dsh plugin add dsh-plugin-space@0.2.5</code> <code>npx -y --prefer-online agent-co-space@latest install --agent workbuddy</code>';
  assert.throws(() => renderStableSite(source, '0.2.8-rc.1'));
  assert.throws(() => validateStableSite(source.replace('0.2.5', 'rc')));
  assert.throws(() => validateStableSite(source.replace('@latest', '@rc')));
  assert.throws(() => validateStableSite(source.replace('@latest', '@next') + ' agent-co-space@latest'));
});
