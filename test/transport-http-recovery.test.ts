import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, type ServerResponse } from 'node:http';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { assertReviewApiMethod, createReviewApi } from '../packages/adapter-contract/src/index.ts';
import { createDocumentChangeSync } from '../packages/review-ui/src/document-change-sync.ts';
import { api, subscribeDocumentChanges } from '../packages/transport-http/client.ts';
import { COSPACE_API_PATH, COSPACE_EVENTS_PATH } from '../packages/transport-http/http-handler.ts';

async function waitFor(check: () => boolean, message: string): Promise<void> {
  const deadline = Date.now() + 4_000;
  while (!check() && Date.now() < deadline) await delay(10);
  assert.ok(check(), message);
}

test(
  'HTTP stream loss falls back to snapshots before reconnecting',
  { timeout: 12_000 },
  async () => {
    let hostRevision = 1;
    let snapshotRevision = 1;
    let documentRevision = 1;
    let treeRevision = 1;
    const statuses: string[] = [];
    const requests: string[] = [];
    const streams: ServerResponse[] = [];
    const server = createServer((request, response) => {
      if (request.method === 'GET' && request.url?.startsWith(`${COSPACE_EVENTS_PATH}?`)) {
        streams.push(response);
        if (streams.length === 1) {
          response.writeHead(200, { 'content-type': 'text/event-stream' });
          response.flushHeaders();
        }
        return;
      }
      if (request.method !== 'POST' || request.url !== COSPACE_API_PATH) {
        response.writeHead(404).end();
        return;
      }

      let payload = '';
      request.setEncoding('utf8');
      request.on('data', (chunk: string) => {
        payload += chunk;
      });
      request.on('end', () => {
        const input = JSON.parse(payload) as { method: string };
        requests.push(input.method);
        const documents = [
          { id: 'doc-1', title: 'Review', version: snapshotRevision, revision: snapshotRevision },
        ];
        let result: unknown;
        if (input.method === 'getDocumentSummaries') result = documents;
        else if (input.method === 'getTreeSnapshot')
          result = { treeRevision: snapshotRevision, documents, nodes: [] };
        else {
          response.writeHead(400).end();
          return;
        }
        response
          .writeHead(200, { 'content-type': 'application/json' })
          .end(JSON.stringify({ result }));
      });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address !== 'string');

    const originalFetch = globalThis.fetch;
    globalThis.fetch = (input, options) =>
      originalFetch(new URL(String(input), `http://127.0.0.1:${address.port}`), options);
    const reviewApi = createReviewApi({ request: api });
    const sync = createDocumentChangeSync({
      request: (method, args) => reviewApi.request(assertReviewApiMethod(method), args as never),
      subscribe: (listener, onStatus) =>
        subscribeDocumentChanges(listener, (status) => {
          statuses.push(status);
          onStatus?.(status);
        }),
      getTarget: () => ({
        docId: 'doc-1',
        revision: documentRevision,
        reload: () => {
          documentRevision = hostRevision;
        },
      }),
      onListRefresh: async (snapshot) => {
        if (snapshot) treeRevision = snapshot.treeRevision;
      },
      debounceMs: 0,
      delayMs: 10,
      maxDelayMs: 40,
      isHidden: () => false,
    });

    try {
      sync.start();
      await waitFor(
        () => statuses.includes('connected'),
        'the initial HTTP event stream did not connect',
      );
      const initialStream = streams[0];
      assert.ok(initialStream);
      hostRevision = 2;
      snapshotRevision = 2;
      initialStream.end();
      await waitFor(
        () => statuses.includes('disconnected'),
        'the closed HTTP stream was not reported',
      );
      await waitFor(
        () => documentRevision === 2 && treeRevision === 2,
        `snapshot polling did not recover the document and tree after HTTP stream loss (document=${documentRevision}, tree=${treeRevision}, HTTP methods=${requests.join(', ') || 'none'})`,
      );
      assert.ok(requests.includes('getDocumentSummaries'));
      assert.ok(requests.includes('getTreeSnapshot'));

      await waitFor(() => streams.length > 1, 'the transport did not open a new HTTP stream');
      const reconnected = streams[1];
      assert.ok(reconnected);
      hostRevision = 3;
      reconnected.writeHead(200, { 'content-type': 'text/event-stream' });
      reconnected.write(
        'id: 1\nevent: document.changed\ndata: {"documentId":"doc-1","revision":3}\n\n',
      );
      await waitFor(
        () => statuses.at(-1) === 'connected' && documentRevision === 3,
        'the reconnected HTTP stream did not deliver the next revision',
      );
    } finally {
      sync.stop();
      globalThis.fetch = originalFetch;
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  },
);
