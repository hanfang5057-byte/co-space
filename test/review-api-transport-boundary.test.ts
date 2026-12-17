import assert from 'node:assert/strict';
import test from 'node:test';
import { api } from '../packages/transport-http/client.ts';

test('the HTTP Review API client validates requests and responses at its boundary', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches += 1;
    throw new Error('malformed input must be rejected before fetch');
  };
  await assert.rejects(api('readDocument', { docId: '' }), { code: 'INVALID_INPUT' });
  await assert.rejects(
    api('createComment', {
      docId: 'doc-1',
      quote: 'text',
      body: 'note',
      anchor: { from: 0, to: 4, version: 0, alternateSchema: true },
    } as never),
    { code: 'INVALID_INPUT' },
  );
  assert.equal(fetches, 0);

  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        result: {
          id: 'doc-1',
          title: 'Document',
          content: 'body',
          version: 0,
          suggestions: [null],
          comments: [123],
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  await assert.rejects(api('readDocument', { docId: 'doc-1' }), {
    code: 'INVALID_RESPONSE',
  });

  globalThis.fetch = async () =>
    new Response(
      JSON.stringify({
        result: [{ id: 'personal', name: 'Space', ignored: 'not exposed' }],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  assert.deepEqual(await api('listSpaces'), [{ id: 'personal', name: 'Space' }]);
});
