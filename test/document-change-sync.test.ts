import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { documentSummary } from '../packages/review-core/index.ts';
import { createChangeStreamHandler } from '../packages/transport-http/change-stream.ts';
import { createDocumentChangeSync } from '../packages/review-ui/src/document-change-sync.ts';
import { createServices, type KernelSpaceChange } from './support/node-services.ts';
interface TestRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  complete: boolean;
  on: (event: string, listener: () => void) => void;
}
interface TestResponse {
  chunks: string[];
  headers: Record<string, string>;
  status: number | null;
  ended: boolean;
  writeHead: (status: number, headers?: Record<string, string>) => void;
  flushHeaders: () => void;
  write: (chunk: string) => boolean;
  end: () => void;
  on: (event: string, listener: () => void) => void;
}

function readDocument(space: ReturnType<typeof createServices>['space'], id: string) {
  const document = space.readDocument(id);
  assert.ok(document);
  return document;
}

test('kernel storage publishes committed visible changes once and ignores idempotent replays', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-change-feed-'));
  const services = createServices(home);
  const { space } = services;
  const events: KernelSpaceChange[] = [];
  const unsubscribe = services.subscribeChanges((event) => events.push(event));
  try {
    const document = space.createDocument({ content: 'abc', operationId: 'create' });
    const docId = document.id;
    assert.deepEqual(
      events
        .filter((event) => event.type !== 'tree.changed')
        .map(({ cursor, documentId, revision, kinds }) => ({
          cursor,
          documentId,
          revision,
          kinds,
        })),
      [
        {
          cursor: 1,
          documentId: docId,
          revision: undefined,
          kinds: ['document.changed'],
        },
      ],
    );

    const proposal = {
      docId,
      baseVersion: 0,
      from: 0,
      to: 1,
      expected: 'a',
      replacement: 'A',
      operationId: 'proposal',
    };
    space.propose(proposal);
    const revisionAfterProposal = readDocument(space, docId).revision;
    assert.equal(revisionAfterProposal, 1);
    space.propose(proposal);
    assert.equal(readDocument(space, docId).revision, revisionAfterProposal);
    assert.equal(events.filter((event) => event.type !== 'tree.changed').length, 2);
    assert.deepEqual(events.filter((event) => event.type !== 'tree.changed')[1]!.kinds, [
      'document.changed',
    ]);

    const suggestionId = readDocument(space, docId).suggestions[0]!.id;
    space.decide({ docId, suggestionId, decision: 'reject', operationId: 'reject' });
    assert.equal(readDocument(space, docId).revision, 2);
    assert.deepEqual(events.filter((event) => event.type !== 'tree.changed')[2]!.kinds, [
      'document.changed',
    ]);

    const comment = space.createComment({
      docId,
      quote: 'a',
      body: 'clarify',
      anchor: { from: 0, to: 1, version: 0 },
      operationId: 'create-comment',
    });
    assert.equal(readDocument(space, docId).revision, 3);
    const send = await space.prepareSend({
      docId,
      commentIds: [comment.id],
      sessionId: 'session',
      operationId: 'send',
    });
    assert.equal(send.status, 'sending');
    assert.equal(readDocument(space, docId).revision, 4);
    await space.finishSend({ operationId: 'send', status: 'sent' });
    assert.equal(readDocument(space, docId).revision, 5);
    assert.deepEqual(
      events
        .filter(
          (event): event is Extract<KernelSpaceChange, { type: 'changed' }> =>
            event.type === 'changed',
        )
        .slice(-3)
        .map((event) => event.kinds),
      [['document.changed'], ['document.changed'], ['document.changed']],
    );

    await space.deleteDocument({
      docId,
      baseTreeRevision: space.getTreeSnapshot().treeRevision,
      operationId: 'delete-doc',
    });
    const lastChange = events
      .filter(
        (event): event is Extract<KernelSpaceChange, { type: 'changed' }> =>
          event.type === 'changed',
      )
      .at(-1);
    assert.equal(lastChange?.deleted, true);
    assert.equal(lastChange?.revision, undefined);
    const replay = services.getChangesAfter(2);
    assert.equal(replay.reset, false);
    assert.equal(replay.events[0]!.cursor, 3);
    assert.equal(services.getChangesAfter(999).reset, true);
  } finally {
    unsubscribe();
    services.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('decisions return a current authoritative document while preserving idempotent decision results', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-decision-snapshot-'));
  const services = createServices(home);
  const { space } = services;
  try {
    const content = 'one two';
    const document = space.createDocument({ content, operationId: 'create' });
    const docId = document.id;
    const first = space.propose({
      docId,
      baseVersion: 0,
      from: 0,
      to: 3,
      expected: 'one',
      replacement: 'ONE LONG',
      operationId: 'first',
    });
    const second = space.propose({
      docId,
      baseVersion: 0,
      from: 4,
      to: 7,
      expected: 'two',
      replacement: 'TWO',
      operationId: 'second',
    });

    const accepted = space.decide({
      docId,
      suggestionId: String(first.suggestion.id),
      decision: 'accept',
      operationId: 'accept-first',
    });
    assert.equal(accepted.status, 'accepted');
    const acceptedDocument = await space.readReviewDocument(docId);
    assert.ok(acceptedDocument);
    assert.equal(acceptedDocument.content, 'ONE LONG two');
    assert.equal(acceptedDocument.revision, readDocument(space, docId).revision);
    assert.deepEqual(
      acceptedDocument.suggestions.map(({ id, from, to, status }) => ({
        id,
        from,
        to,
        status,
      })),
      [{ id: second.suggestion.id, from: 9, to: 12, status: 'pending' }],
    );

    const rejected = space.decide({
      docId,
      suggestionId: String(second.suggestion.id),
      decision: 'reject',
      operationId: 'reject-second',
    });
    assert.equal(rejected.status, 'rejected');
    const rejectedDocument = await space.readReviewDocument(docId);
    assert.ok(rejectedDocument);
    assert.equal(rejectedDocument.suggestions.length, 0);
    assert.equal(rejectedDocument.revision, readDocument(space, docId).revision);
    const replay = space.decide({
      docId,
      suggestionId: String(first.suggestion.id),
      decision: 'accept',
      operationId: 'accept-first',
    });
    assert.equal(replay.status, 'accepted');
    const replayDocument = await space.readReviewDocument(docId);
    assert.ok(replayDocument);
    assert.equal(replayDocument.content, 'ONE LONG two');
    assert.equal(replayDocument.revision, rejectedDocument.revision);
    assert.deepEqual(replayDocument.suggestions, []);
  } finally {
    services.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('document sync deduplicates an SSE revision already applied from a mutation response', async () => {
  const revisionRef = { current: 8 };
  let reloadCount = 0;
  const target = {
    docId: 'doc',
    revision: 7,
    revisionRef,
    reload: async () => {
      reloadCount += 1;
    },
  };
  const timers = new Map();
  let timerId = 0;
  const sync = createDocumentChangeSync({
    request: async () => [],
    getTarget: () => target,
    isHidden: () => false,
    debounceMs: 1,
    timers: {
      setTimeout(callback) {
        const id = ++timerId as unknown as ReturnType<typeof setTimeout>;
        timers.set(Number(id), callback);
        return id;
      },
      clearTimeout(id) {
        timers.delete(Number(id));
      },
    },
  });
  try {
    sync.start();
    const eventPromise = sync.deliver({ type: 'changed', documentId: 'doc', revision: 8 });
    const callback = [...timers.values()].at(-1);
    callback();
    await eventPromise;
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(reloadCount, 0);

    const newerEvent = sync.deliver({ type: 'changed', documentId: 'doc', revision: 9 });
    [...timers.values()].at(-1)();
    await newerEvent;
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(reloadCount, 1);
  } finally {
    sync.stop();
  }
});

test('document summaries include title metadata without exposing the document body', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-document-summary-'));
  const services = createServices(home);
  const { space } = services;
  try {
    const document = space.createDocument({
      content: '# Secret title\n\nlarge body',
      operationId: 'create',
    });
    const summary = documentSummary(readDocument(space, document.id));
    assert.deepEqual(
      Object.keys(summary).sort(),
      ['createdAt', 'id', 'pending', 'revision', 'title', 'updatedAt', 'version'].sort(),
    );
    assert.equal(summary.id, document.id);
    assert.equal(summary.title, 'Secret title');
    assert.equal(summary.version, 0);
    assert.equal(summary.revision, 0);
    assert.equal(summary.pending, 0);
    assert.ok(!('content' in summary));
  } finally {
    services.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('SSE handler authenticates local streams, replays cursors, emits changes, and closes owned streams', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-change-sse-'));
  const services = createServices(home);
  const { space } = services;
  const handler = createChangeStreamHandler(services, {
    token: 'local-token',
    runtimeId: 'runtime-1',
  });
  try {
    const document = space.createDocument({ content: 'abc', operationId: 'create' });
    const docId = document.id;
    const unauthorizedResponse = createResponse();
    handler(createRequest('/cospace-events?after=0&runtimeId=runtime-1', {}), unauthorizedResponse);
    assert.equal(unauthorizedResponse.status, 403);

    const response = createResponse();
    handler(
      createRequest('/cospace-events?after=0&runtimeId=runtime-1', {
        'x-cospace-token': 'local-token',
      }),
      response,
    );
    assert.equal(response.status, 200);
    assert.match(response.headers['content-type'] ?? '', /^text\/event-stream/);
    const initial = response.chunks.join('');
    assert.match(initial, /event: ready/);
    assert.match(initial, /"cursor":0\}/);
    assert.match(initial, /id: 1\nevent: document.changed/);
    assert.doesNotMatch(initial, /"content"/);

    space.propose({
      docId,
      baseVersion: 0,
      from: 0,
      to: 1,
      expected: 'a',
      replacement: 'A',
      operationId: 'proposal',
    });
    assert.match(response.chunks.join(''), /id: 3\nevent: document.changed/);
    assert.match(response.chunks.join(''), /"kinds":\["document.changed"\]/);

    // A cursor past the retained window is not a resume point: ready reports the
    // current cursor the following reset establishes, never the stale request.
    const stale = createResponse();
    handler(
      createRequest('/cospace-events?after=999&runtimeId=runtime-1', {
        'x-cospace-token': 'local-token',
      }),
      stale,
    );
    const staleText = stale.chunks.join('');
    assert.match(staleText, /event: ready\ndata: \{"runtimeId":"runtime-1","cursor":3\}/);
    assert.match(staleText, /event: reset\ndata: \{"runtimeId":"runtime-1","cursor":3\}/);
    assert.doesNotMatch(staleText, /999/);
    handler.closeAll();
    assert.equal(response.ended, true);
    const lastLength = response.chunks.join('').length;
    space.decide({
      docId,
      suggestionId: readDocument(space, docId).suggestions[0]!.id,
      decision: 'reject',
      operationId: 'reject',
    });
    assert.equal(response.chunks.join('').length, lastLength);
  } finally {
    handler.closeAll();
    services.close();
    rmSync(home, { recursive: true, force: true });
  }
});

function createRequest(url: string, headers: Record<string, string>): TestRequest {
  return { method: 'GET', url, headers, complete: true, on() {} };
}

function createResponse(): TestResponse {
  const res: TestResponse = {
    chunks: [],
    headers: {},
    status: null,
    ended: false,
    on() {},
    flushHeaders() {},
    writeHead(status, headers) {
      res.status = status;
      res.headers = headers ?? {};
    },
    write(chunk) {
      res.chunks.push(String(chunk));
      return true;
    },
    end() {
      res.ended = true;
    },
  };
  return res;
}

test('batch suggestions cannot override the document or base version', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-batch-isolation-'));
  const services = createServices(home);
  const { space } = services;
  try {
    const a = space.createDocument({ content: '# hello', operationId: 'create-a' });
    const b = space.createDocument({ content: '# hello', operationId: 'create-b' });
    const item = {
      from: 2,
      to: 7,
      expected: 'hello',
      replacement: 'world',
      operationId: 'proposal',
    };
    for (const extra of [{ docId: 'b' }, { baseVersion: 1 }, { unexpected: true }]) {
      assert.throws(
        () =>
          space.proposeBatch({
            docId: a.id,
            baseVersion: 0,
            suggestions: [{ ...item, ...extra }],
          }),
        (error: unknown) =>
          error !== null &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === 'INVALID_INPUT',
      );
    }
    assert.equal(readDocument(space, b.id).suggestions.length, 0);
    assert.equal(services.getChangesAfter(4).events.length, 0);
  } finally {
    services.close();
    rmSync(home, { recursive: true, force: true });
  }
});
