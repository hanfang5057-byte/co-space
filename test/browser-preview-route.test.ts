import test from 'node:test';
import assert from 'node:assert/strict';
import { previewDocumentIdFromPath } from '../apps/browser-extension/preview-route.ts';

const locator = 'A'.repeat(32);
const encoded = Buffer.from('draft / 文档').toString('base64url');

test('preview paths carry the stable Host locator before the encoded document id', () => {
  assert.equal(previewDocumentIdFromPath(`/review/${locator}/${encoded}/`), 'draft / 文档');
  assert.equal(previewDocumentIdFromPath(`/review/${encoded}/`), null);
  assert.equal(previewDocumentIdFromPath(`/review/${locator}/${encoded}`), null);
  assert.equal(previewDocumentIdFromPath(`/review/${locator.slice(1)}/${encoded}/`), null);
  assert.equal(previewDocumentIdFromPath(`/review/${locator}/${encoded}/extra/`), null);
  assert.equal(previewDocumentIdFromPath(`/review/${locator}/${encoded}/?document=other`), null);
  assert.equal(previewDocumentIdFromPath('/review/' + locator + '/'), null);
  assert.equal(previewDocumentIdFromPath('/review/' + locator + '/__8/'), null);
});
