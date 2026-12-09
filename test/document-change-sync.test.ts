import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SpaceService } from '../packages/storage-sqlite/src/space-service.ts';
import { createChangeStreamHandler } from '../packages/transport-http/change-stream.ts';
import { createDocumentChangeSync } from '../packages/review-ui/src/document-change-sync.ts';

type SpaceChange = Parameters<Parameters<SpaceService['subscribeChanges']>[0]>[0];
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

test('SpaceService publishes committed visible changes once and ignores idempotent replays', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-change-feed-'));
  const space = new SpaceService(home);
  const events: SpaceChange[] = [];
  const unsubscribe = space.subscribeChanges((event) => events.push(event));
  try {
    space.createDocument({ id: 'doc', content: 'abc', operationId: 'create' });
    assert.deepEqual(
      events
        .filter((event) => event.type !== 'tree.changed')
        .map(({ cursor, documentId, revision, kinds }) => ({
          cursor,
          documentId,
          revision,
          kinds,
        })),
      [{ cursor: 1, documentId: 'doc', revision: 0, kinds: ['document.created'] }],
    );

    const proposal = {
      docId: 'doc',
      baseVersion: 0,
      from: 0,
      to: 1,
      expected: 'a',
      replacement: 'A',
      operationId: 'proposal',
    };
    space.propose(proposal);
    const revisionAfterProposal = space.readDocument('doc').revision;
    assert.equal(revisionAfterProposal, 1);
    space.propose(proposal);
    assert.equal(space.readDocument('doc').revision, revisionAfterProposal);
    assert.equal(events.filter((event) => event.type !== 'tree.changed').length, 2);
    assert.deepEqual(events.filter((event) => event.type !== 'tree.changed')[1]!.kinds, [
      'suggestions',
    ]);

    const suggestionId = space.readDocument('doc').suggestions[0]!.id;
    space.decide({ docId: 'doc', suggestionId, decision: 'reject', operationId: 'reject' });
    assert.equal(space.readDocument('doc').revision, 2);
    assert.deepEqual(events.filter((event) => event.type !== 'tree.changed')[2]!.kinds, [
      'suggestions',
    ]);

    const comment = space.createComment({
      docId: 'doc',
      quote: 'a',
      body: 'clarify',
      anchor: { from: 0, to: 1, version: 0 },
    });
    assert.equal(space.readDocument('doc').revision, 3);
    const send = space.prepareSend({
      docId: 'doc',
      commentIds: [comment.id],
      sessionId: 'session',
      operationId: 'send',
    });
    assert.equal(send.status, 'sending');
    assert.equal(space.readDocument('doc').revision, 4);
    space.finishSend({ operationId: 'send', status: 'sent' });
    assert.equal(space.readDocument('doc').revision, 5);
    assert.deepEqual(
      events
        .filter(
          (event): event is Extract<SpaceChange, { type: 'changed' }> => event.type === 'changed',
        )
        .slice(-3)
        .map((event) => event.kinds),
      [['comments'], ['comments'], ['comments']],
    );

    space.deleteDocument('doc');
    const lastChange = events
      .filter(
        (event): event is Extract<SpaceChange, { type: 'changed' }> => event.type === 'changed',
      )
      .at(-1);
    assert.equal(lastChange?.deleted, true);
    assert.equal(lastChange?.revision, null);
    const replay = space.getChangesAfter(2);
    assert.equal(replay.reset, false);
    assert.equal(replay.events[0]!.cursor, 3);
    assert.equal(space.getChangesAfter(999).reset, true);
  } finally {
    unsubscribe();
    space.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('decisions return a current authoritative snapshot while preserving idempotent decision results', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-decision-snapshot-'));
  const space = new SpaceService(home);
  try {
    const content = 'one two';
    space.createDocument({ id: 'doc', content, operationId: 'create' });
    const first = space.propose({
      docId: 'doc',
      baseVersion: 0,
      from: 0,
      to: 3,
      expected: 'one',
      replacement: 'ONE LONG',
      operationId: 'first',
    });
    const second = space.propose({
      docId: 'doc',
      baseVersion: 0,
      from: 4,
      to: 7,
      expected: 'two',
      replacement: 'TWO',
      operationId: 'second',
    });

    const accepted = space.decide({
      docId: 'doc',
      suggestionId: String(first.suggestion.id),
      decision: 'accept',
      operationId: 'accept-first',
    });
    assert.equal(accepted.status, 'accepted');
    assert.equal(accepted.document.content, 'ONE LONG two');
    assert.equal(accepted.document.revision, space.readDocument('doc').revision);
    assert.deepEqual(
      accepted.document.suggestions.map(({ id, from, to, status }) => ({ id, from, to, status })),
      [{ id: second.suggestion.id, from: 9, to: 12, status: 'pending' }],
    );

    const rejected = space.decide({
      docId: 'doc',
      suggestionId: String(second.suggestion.id),
      decision: 'reject',
      operationId: 'reject-second',
    });
    assert.equal(rejected.document.suggestions.length, 0);
    assert.equal(rejected.document.revision, space.readDocument('doc').revision);
    const replay = space.decide({
      docId: 'doc',
      suggestionId: String(first.suggestion.id),
      decision: 'accept',
      operationId: 'accept-first',
    });
    assert.equal(replay.status, 'accepted');
    assert.equal(replay.document.content, 'ONE LONG two');
    assert.equal(replay.document.revision, rejected.document.revision);
    assert.deepEqual(replay.document.suggestions, []);
  } finally {
    space.close();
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

test('document summaries project metadata without exposing or deriving titles from document bodies', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-document-summary-'));
  const space = new SpaceService(home);
  try {
    space.createDocument({
      id: 'doc',
      content: '# Secret title\n\nlarge body',
      operationId: 'create',
    });
    const summary = space.getDocumentSummaries()[0];
    assert.ok(summary);
    assert.deepEqual(
      Object.keys(summary).sort(),
      ['createdAt', 'id', 'pending', 'revision', 'updatedAt', 'version'].sort(),
    );
    assert.equal(summary.id, 'doc');
    assert.equal(summary.version, 0);
    assert.equal(summary.revision, 0);
    assert.equal(summary.pending, 0);
  } finally {
    space.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('SSE handler authenticates local streams, replays cursors, emits changes, and closes owned streams', () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-change-sse-'));
  const space = new SpaceService(home);
  const handler = createChangeStreamHandler(space, {
    token: 'local-token',
    runtimeId: 'runtime-1',
  });
  try {
    space.createDocument({ id: 'doc', content: 'abc', operationId: 'create' });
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
      docId: 'doc',
      baseVersion: 0,
      from: 0,
      to: 1,
      expected: 'a',
      replacement: 'A',
      operationId: 'proposal',
    });
    assert.match(response.chunks.join(''), /id: 3\nevent: document.changed/);
    assert.match(response.chunks.join(''), /"kinds":\["suggestions"\]/);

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
      docId: 'doc',
      suggestionId: space.readDocument('doc').suggestions[0]!.id,
      decision: 'reject',
      operationId: 'reject',
    });
    assert.equal(response.chunks.join('').length, lastLength);
  } finally {
    handler.closeAll();
    space.close();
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
  const space = new SpaceService(home);
  try {
    for (const id of ['a', 'b'])
      space.createDocument({ id, content: '# hello', operationId: `create-${id}` });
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
          space.proposeBatch({ docId: 'a', baseVersion: 0, suggestions: [{ ...item, ...extra }] }),
        (error: unknown) =>
          error !== null &&
          typeof error === 'object' &&
          'code' in error &&
          error.code === 'INVALID_INPUT',
      );
    }
    assert.equal(space.listSuggestions('b').suggestions.length, 0);
    assert.equal(space.getChangesAfter(4).events.length, 0);
  } finally {
    space.close();
    rmSync(home, { recursive: true, force: true });
  }
});
