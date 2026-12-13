import assert from 'node:assert/strict';
import test from 'node:test';
import { parseExtensionRequest } from '../apps/browser-extension/messages.ts';

test('the extension parses backup messages without trusting their shape', () => {
  assert.deepEqual(parseExtensionRequest({ type: 'backup-import-begin' }), {
    type: 'backup-import-begin',
  });
  assert.deepEqual(
    parseExtensionRequest({
      type: 'backup-import-finish',
      token: 'token',
      manifestText: '{"parts":1}',
    }),
    { type: 'backup-import-finish', token: 'token', manifestText: '{"parts":1}' },
  );
  assert.deepEqual(parseExtensionRequest({ type: 'backup-import-finish', token: 'token' }), {
    type: 'backup-import-finish',
    token: 'token',
  });
  assert.equal(
    parseExtensionRequest({ type: 'backup-import-finish', token: 'token', manifestText: 3 }),
    null,
  );
  assert.equal(parseExtensionRequest({ type: 'backup-import-part', token: 't', index: -1 }), null);
  assert.equal(parseExtensionRequest({ type: 'not-a-message' }), null);
  assert.equal(parseExtensionRequest(null), null);
});

test('the extension rejects malformed review and comment messages', () => {
  assert.equal(parseExtensionRequest({ type: 'review-api' }), null);
  assert.equal(parseExtensionRequest({ type: 'comment', id: 'doc', revision: 0 }), null);
  assert.deepEqual(
    parseExtensionRequest({
      type: 'comment',
      id: 'doc',
      revision: 1,
      quote: 'a',
      text: 'b',
      anchor: { from: 0, to: 1 },
    }),
    {
      type: 'comment',
      id: 'doc',
      revision: 1,
      quote: 'a',
      text: 'b',
      anchor: { from: 0, to: 1 },
    },
  );
});
