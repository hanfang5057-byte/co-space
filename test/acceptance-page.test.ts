import assert from 'node:assert/strict';
import test from 'node:test';
import { parsePageCommand } from '../scripts/lib/acceptance-page.mts';
import { extensionIdFromKey, pageKind, sanitizedUrl } from '../scripts/lib/cdp-page.mts';

test('acceptance page commands accept bounded operations', () => {
  assert.deepEqual(parsePageCommand({ op: 'open', kind: 'popup' }), { op: 'open', kind: 'popup' });
  assert.deepEqual(parsePageCommand({ op: 'locate', kind: 'review' }), {
    op: 'locate',
    kind: 'review',
  });
  assert.deepEqual(parsePageCommand({ op: 'state', target: 'A'.repeat(32) }), {
    op: 'state',
    target: 'A'.repeat(32),
  });
  assert.deepEqual(
    parsePageCommand({
      op: 'type',
      target: 'A'.repeat(32),
      selector: '#name',
      text: 'synthetic',
    }),
    { op: 'type', target: 'A'.repeat(32), selector: '#name', text: 'synthetic' },
  );
  assert.deepEqual(
    parsePageCommand({ op: 'wait', target: 'A'.repeat(32), text: 'ready', timeoutMs: 500 }),
    { op: 'wait', target: 'A'.repeat(32), text: 'ready', timeoutMs: 500 },
  );
  assert.deepEqual(
    parsePageCommand({ op: 'screenshot', target: 'A'.repeat(32), name: 'review-1' }),
    { op: 'screenshot', target: 'A'.repeat(32), name: 'review-1' },
  );
});

test('acceptance page commands reject unbounded or cross-instance fields', () => {
  assert.equal(parsePageCommand({ op: 'open', kind: 'file' }), undefined);
  assert.equal(parsePageCommand({ op: 'locate', kind: 'synthetic' }), undefined);
  assert.equal(parsePageCommand({ op: 'state', target: 'not-a-target' }), undefined);
  assert.equal(
    parsePageCommand({ op: 'state', target: 'A'.repeat(32), url: 'http://127.0.0.1:9222' }),
    undefined,
  );
  assert.equal(
    parsePageCommand({ op: 'click', target: 'A'.repeat(32), selector: 'a'.repeat(201) }),
    undefined,
  );
  assert.equal(
    parsePageCommand({
      op: 'type',
      target: 'A'.repeat(32),
      selector: '#name',
      text: 'x'.repeat(2001),
    }),
    undefined,
  );
  assert.equal(
    parsePageCommand({ op: 'wait', target: 'A'.repeat(32), timeoutMs: 5000 }),
    undefined,
  );
  assert.equal(
    parsePageCommand({ op: 'screenshot', target: 'A'.repeat(32), name: '../escaped' }),
    undefined,
  );
});

test('browser page helpers keep only local review surfaces and identifiers redacted', () => {
  assert.equal(pageKind('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/popup.html'), 'popup');
  assert.equal(
    pageKind('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/review.html?id=private'),
    'review',
  );
  assert.equal(pageKind('http://127.0.0.1:1234/review/secret/'), 'review');
  assert.equal(pageKind('https://example.com/review/secret/'), undefined);
  assert.equal(
    sanitizedUrl('http://127.0.0.1:1234/review/secret/?token=private'),
    'http://127.0.0.1:1234/review/<redacted>/',
  );
  assert.equal(
    sanitizedUrl('chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/review.html?id=secret'),
    'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/review.html',
  );
  const key = Buffer.from('synthetic-public-key').toString('base64');
  assert.match(extensionIdFromKey(key) ?? '', /^[a-p]{32}$/);
});
