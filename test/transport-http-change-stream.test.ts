import test from 'node:test';
import assert from 'node:assert/strict';
import type { ReviewChangeEvent } from '../packages/adapter-contract/src/index.ts';
import { subscribeDocumentChanges } from '../packages/transport-http/client.ts';

const frame = (event: string, id: string | null, data: unknown): string =>
  `${id === null ? '' : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;

async function waitFor(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error('Timed out waiting for a change event');
}

test('the browser transport accepts the Host document.changed SSE event', async () => {
  const originalFetch = globalThis.fetch;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(frame('ready', null, { runtimeId: 'host-1', cursor: 0 })));
      controller.enqueue(
        encoder.encode(
          frame('document.changed', '1', {
            documentId: 'doc-1',
            revision: 3,
            kinds: ['document.changed'],
            runtimeId: 'host-1',
          }),
        ),
      );
      controller.close();
    },
  });
  globalThis.fetch = (async () =>
    new Response(body, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    })) as typeof fetch;
  const events: ReviewChangeEvent[] = [];
  const unsubscribe = subscribeDocumentChanges((event) => events.push(event));
  try {
    await waitFor(() => events.some((event) => event.type === 'changed'));
    const changed = events.find((event) => event.type === 'changed');
    assert.ok(changed);
    if (changed.type !== 'changed') throw new Error('Expected a changed event');
    assert.equal(changed.documentId, 'doc-1');
    assert.equal(changed.revision, 3);
    assert.deepEqual(changed.kinds, ['document.changed']);
  } finally {
    unsubscribe();
    globalThis.fetch = originalFetch;
  }
});
