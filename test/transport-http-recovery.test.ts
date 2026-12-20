import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { assertReviewApiMethod, createReviewApi } from '../packages/adapter-contract/src/index.ts';
import { createDocumentChangeSync } from '../packages/review-ui/src/document-change-sync.ts';
import { api, subscribeDocumentChanges } from '../packages/transport-http/client.ts';
import {
  COSPACE_API_PATH,
  COSPACE_EVENTS_PATH,
  createHttpHandler,
  type HttpRequest,
  type HttpResponse,
} from '../packages/transport-http/http-handler.ts';
import { createTestHostApi } from './support/node-host-api.ts';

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

test('loopback HTTP response loss retries one committed create and rejects a different payload', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cospace-http-replay-'));
  const host = createTestHostApi({ home, prompt: async () => ({ accepted: true }) });
  let dropNext = false;
  let dropped: { status: number; body: string } | undefined;
  const server = createServer(async (request, response) => {
    if (request.method === 'POST' && request.url === COSPACE_API_PATH) {
      const capture = { status: 200, headers: {} as Record<string, string>, body: '' };
      const proxy = {
        setHeader(key: string, value: string) {
          capture.headers[key] = value;
        },
        writeHead(status: number, headers: Record<string, string> = {}) {
          capture.status = status;
          Object.assign(capture.headers, headers);
        },
        end(body = '') {
          capture.body = body;
          if (dropNext) {
            dropNext = false;
            dropped = { status: capture.status, body: capture.body };
            response.socket?.destroy();
            return;
          }
          response.writeHead(capture.status, capture.headers);
          response.end(capture.body);
        },
      };
      await createHttpHandler(host)(request as unknown as HttpRequest, proxy as HttpResponse);
      return;
    }
    response.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, options) =>
    originalFetch(new URL(String(input), `http://127.0.0.1:${address.port}`), options);
  try {
    const create = { content: '# Committed before response loss', operationId: 'http-drop-create' };
    dropNext = true;
    await assert.rejects(api('createDocument', create), { code: 'REQUEST_FAILED' });
    assert.ok(dropped, 'the first response was not captured for the drop');
    assert.equal(dropped.status, 200);
    const droppedBody = JSON.parse(dropped.body) as { result?: { id?: unknown } };
    assert.equal(typeof droppedBody.result?.id, 'string');
    const committedId = droppedBody.result!.id as string;
    const beforeRetry = (await host.dispatch('listDocuments')) as { id: string }[];
    assert.deepEqual(
      beforeRetry.map((document) => document.id),
      [committedId],
    );
    const replay = (await api('createDocument', create)) as { id: string };
    assert.equal(replay.id, committedId);
    const afterRetry = (await host.dispatch('listDocuments')) as { id: string }[];
    assert.deepEqual(
      afterRetry.map((document) => document.id),
      [committedId],
    );
    await assert.rejects(api('createDocument', { ...create, content: '# Different payload' }), {
      code: 'OPERATION_ID_CONFLICT',
    });
    assert.equal(((await host.dispatch('listDocuments')) as unknown[]).length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    host.close();
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(home, { recursive: true, force: true });
  }
});

test('HTTP timeout, cancellation and invalid responses end within bounds without leaking response text', async () => {
  let mode: 'hang' | 'invalid' | 'plain-error' = 'hang';
  const server = createServer((request, response) => {
    if (request.url !== COSPACE_API_PATH) {
      response.writeHead(404).end();
      return;
    }
    request.resume();
    if (mode === 'hang') return;
    if (mode === 'invalid') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end('SECRET_INVALID_RESPONSE');
      return;
    }
    response.writeHead(500, { 'content-type': 'text/plain' });
    response.end('SECRET_PLAIN_RESPONSE');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, options) =>
    originalFetch(new URL(String(input), `http://127.0.0.1:${address.port}`), options);
  try {
    mode = 'hang';
    const timeoutStarted = Date.now();
    await assert.rejects(
      api('getTreeSnapshot', {}, { signal: AbortSignal.timeout(120) }),
      (error: Error & { code?: string }) => {
        assert.equal(error.code, 'REQUEST_FAILED');
        assert.doesNotMatch(error.message, /SECRET/u);
        return true;
      },
    );
    assert.ok(Date.now() - timeoutStarted < 2_000, 'HTTP timeout was not bounded');

    const controller = new AbortController();
    const cancelStarted = Date.now();
    const pending = api('getTreeSnapshot', {}, { signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(pending, (error: Error & { code?: string }) => {
      assert.equal(error.code, 'REQUEST_FAILED');
      assert.doesNotMatch(error.message, /SECRET/u);
      return true;
    });
    assert.ok(Date.now() - cancelStarted < 2_000, 'HTTP cancellation was not bounded');

    for (const nextMode of ['invalid', 'plain-error'] as const) {
      mode = nextMode;
      const started = Date.now();
      await assert.rejects(api('getTreeSnapshot', {}), (error: Error & { code?: string }) => {
        assert.equal(error.code, 'REQUEST_FAILED');
        assert.doesNotMatch(error.message, /SECRET/u);
        return true;
      });
      assert.ok(Date.now() - started < 2_000, `${nextMode} response did not fail promptly`);
    }
  } finally {
    globalThis.fetch = originalFetch;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});

test('HTTP response body interruption, timeout and cancellation stay sanitized and bounded', async () => {
  let mode: 'break' | 'hang' = 'hang';
  const server = createServer((request, response) => {
    if (request.url !== COSPACE_API_PATH) {
      response.writeHead(404).end();
      return;
    }
    request.resume();
    response.writeHead(200, { 'content-type': 'application/json' });
    response.write('{"result":"SECRET_PARTIAL_BODY');
    if (mode === 'break') setTimeout(() => response.destroy(), 10);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input, options) =>
    originalFetch(new URL(String(input), `http://127.0.0.1:${address.port}`), options);
  const assertFault = (error: Error & { code?: string; requestId?: string }) => {
    assert.equal(error.code, 'REQUEST_FAILED');
    assert.equal(typeof error.requestId, 'string');
    assert.ok((error.requestId ?? '').length > 0);
    assert.doesNotMatch(error.message, /SECRET/u);
    return true;
  };
  try {
    mode = 'break';
    const breakStarted = Date.now();
    await assert.rejects(api('getTreeSnapshot', {}), assertFault);
    assert.ok(Date.now() - breakStarted < 2_000, 'body interruption was not bounded');

    mode = 'hang';
    const timeoutStarted = Date.now();
    await assert.rejects(
      api('getTreeSnapshot', {}, { signal: AbortSignal.timeout(120) }),
      assertFault,
    );
    assert.ok(Date.now() - timeoutStarted < 2_000, 'body timeout was not bounded');

    const controller = new AbortController();
    const cancelStarted = Date.now();
    const pending = api('getTreeSnapshot', {}, { signal: controller.signal });
    setTimeout(() => controller.abort(), 30);
    await assert.rejects(pending, assertFault);
    assert.ok(Date.now() - cancelStarted < 2_000, 'body cancellation was not bounded');
  } finally {
    globalThis.fetch = originalFetch;
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
});
