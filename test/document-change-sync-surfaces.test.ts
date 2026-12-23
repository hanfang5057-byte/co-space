import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createDocumentChangeSync } from '../packages/review-ui/src/document-change-sync.ts';
import { createReviewApi } from '../packages/adapter-contract/src/index.ts';
import type { ReviewChangeEvent } from '../packages/adapter-contract/src/index.ts';
import { createServices } from './support/node-services.ts';

function readDocument(space: ReturnType<typeof createServices>['space'], id: string) {
  const document = space.readDocument(id);
  assert.ok(document);
  return document;
}

const settle = (ms = 0) => new Promise((resolve) => setTimeout(resolve, ms));

test('a sidebar-style surface reloads when the feed reports a newer revision', async () => {
  const reloads: string[] = [];
  let revision = 3;
  let feed: ((event: ReviewChangeEvent) => void) | null = null;
  const sync = createDocumentChangeSync({
    request: async () => [],
    subscribe: (listener) => {
      feed = listener;
      return () => {
        feed = null;
      };
    },
    // The surface adopts the revision it just loaded, as the real tab does.
    getTarget: () => ({
      docId: 'doc-1',
      revision,
      reload: (id) => {
        reloads.push(id);
        revision = 4;
      },
    }),
    debounceMs: 0,
    isHidden: () => false,
  });
  sync.start();
  assert.equal(typeof feed, 'function', 'the sidebar must subscribe to the change feed');

  await sync.deliver({ type: 'ready', cursor: 1 });
  await sync.deliver({ type: 'changed', documentId: 'doc-1', revision: 4, kinds: ['suggestions'] });
  assert.deepEqual(reloads, ['doc-1']);

  await sync.deliver({ type: 'changed', documentId: 'doc-1', revision: 4, kinds: ['suggestions'] });
  await sync.deliver({ type: 'changed', documentId: 'doc-1', revision: 3, kinds: ['content'] });
  assert.deepEqual(reloads, ['doc-1'], 'a revision the surface already has must not reload');

  await sync.deliver({ type: 'changed', documentId: 'doc-2', revision: 9, kinds: ['content'] });
  assert.deepEqual(reloads, ['doc-1'], 'another document must not reload the open one');

  sync.stop();
  assert.equal(feed, null, 'stop must release the feed');
});

test('a stopped surface ignores changes that arrive after it unsubscribed', async () => {
  const reloads: string[] = [];
  let feed: ((event: ReviewChangeEvent) => void) | null = null;
  let requests = 0;
  const sync = createDocumentChangeSync({
    request: async () => {
      requests += 1;
      return [];
    },
    subscribe: (listener) => {
      feed = listener;
      return () => {
        feed = null;
      };
    },
    getTarget: () => ({ docId: 'doc-1', revision: 1, reload: (id) => reloads.push(id) }),
    debounceMs: 0,
    isHidden: () => false,
  });
  sync.start();
  sync.stop();
  assert.equal(feed, null, 'stop must release the feed');

  // A change already in flight, or delivered after the surface went away, must
  // not reload the document and therefore cannot disturb an editor draft.
  await sync.deliver({ type: 'changed', documentId: 'doc-1', revision: 2 });
  assert.deepEqual(reloads, []);
  assert.equal(requests, 0, 'a stopped surface must not poll either');
});

test('a deleted document reaches the surface that owns it', async () => {
  const deleted: string[] = [];
  const reloads: string[] = [];
  const sync = createDocumentChangeSync({
    request: async () => [],
    getTarget: () => ({ docId: 'doc-1', revision: 5, reload: (id) => reloads.push(id) }),
    onDeleted: (id) => deleted.push(id),
    debounceMs: 0,
    isHidden: () => false,
  });
  sync.start();
  await sync.deliver({ type: 'changed', documentId: 'doc-1', deleted: true });
  assert.deepEqual(deleted, ['doc-1']);
  assert.deepEqual(reloads, []);
  sync.stop();
});

test('the page surface trusts its document list for reloads and deletions', async () => {
  const reloads: string[] = [];
  const deleted: string[] = [];
  let rows = [{ id: 'doc-1', revision: 6 }];
  const sync = createDocumentChangeSync({
    request: async () => [],
    getTarget: () => ({ docId: 'doc-1', revision: 4, reload: (id) => reloads.push(id) }),
    onListRefresh: async () => rows,
    onDeleted: (id) => deleted.push(id),
    debounceMs: 0,
    isHidden: () => false,
  });
  sync.start();
  await sync.deliver({ type: 'tree.changed', treeRevision: 2 });
  assert.deepEqual(reloads, ['doc-1'], 'a tree change refreshes the list and the open document');

  rows = [];
  await sync.deliver({ type: 'changed', documentId: 'doc-1', revision: 9 });
  assert.deepEqual(
    deleted,
    ['doc-1'],
    'a document missing from the refreshed list closes the page view',
  );
  sync.stop();
});

test('without a feed the surface falls back to summary polling', async () => {
  const reloads: string[] = [];
  let summaryCalls = 0;
  const sync = createDocumentChangeSync({
    request: async (method) => {
      if (method !== 'getDocumentSummaries') throw new Error(`unexpected ${method}`);
      summaryCalls += 1;
      return [{ id: 'doc-1', revision: 12 }];
    },
    getTarget: () => ({ docId: 'doc-1', revision: 4, reload: (id) => reloads.push(id) }),
    delayMs: 5,
    maxDelayMs: 5,
    isHidden: () => false,
  });
  sync.start();
  await settle(30);
  assert.ok(summaryCalls >= 1, 'polling must ask for summaries');
  assert.ok(reloads.length >= 1, 'polling must reload a document behind the surface');
  sync.stop();
  const callsAtStop = summaryCalls;
  await settle(30);
  assert.equal(summaryCalls, callsAtStop, 'stop must cancel the fallback timer');
});

test('a feed without connection status keeps snapshot polling for missed browser messages', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const documents = [
    { id: 'doc-1', revision: 3 },
    { id: 'doc-created-by-agent', revision: 0 },
  ];
  const reloads: string[] = [];
  let revision = 2;
  let summaryCalls = 0;
  let treeCalls = 0;
  let refreshedDocuments: Array<{ id: string; revision?: number }> = [];
  const sync = createDocumentChangeSync({
    request: async (method) => {
      if (method === 'getDocumentSummaries') {
        summaryCalls += 1;
        return documents;
      }
      if (method === 'getTreeSnapshot') {
        treeCalls += 1;
        return { treeRevision: 1, documents, nodes: [] };
      }
      throw new Error(`unexpected ${method}`);
    },
    // Browser runtime messaging returns an unsubscribe function, but cannot
    // confirm connection state or replay a message that the page missed.
    subscribe: () => () => {},
    getTarget: () => ({
      docId: 'doc-1',
      revision,
      reload: (id) => {
        reloads.push(id);
        revision = 3;
      },
    }),
    onListRefresh: async (snapshot) => {
      if (snapshot) refreshedDocuments = snapshot.documents;
      return refreshedDocuments;
    },
    delayMs: 20,
    maxDelayMs: 120,
    isHidden: () => false,
  });
  sync.start();
  t.after(() => sync.stop());
  // Advance exactly 110 ms, allowing each asynchronous poll to reschedule.
  for (let elapsed = 0; elapsed < 110; elapsed += 10) {
    t.mock.timers.tick(10);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  assert.ok(summaryCalls > 0, 'a listener without connected status must keep polling summaries');
  assert.ok(treeCalls >= 4, 'the fallback must keep polling at a predictable interval');
  assert.ok(
    refreshedDocuments.some((item) => item.id === 'doc-created-by-agent'),
    'the fallback must reveal documents created while the page missed a message',
  );
  assert.deepEqual(
    reloads,
    ['doc-1'],
    'the fallback must reload a document with newer suggestions',
  );
});

test('the snapshot poll satisfies the shared Review API argument contract', async () => {
  // The browser extension cannot report connection state, so the fallback poll is
  // its only way to catch up after a missed runtime message or a hidden tab. That
  // poll goes through createReviewApi, which rejects a call with no argument
  // object; a stub `request` accepts it and hides the break.
  //
  // `hostRevision` is what the service holds; `surfaceRevision` is the copy the
  // open surface has already adopted.
  let hostRevision = 2;
  let surfaceRevision = 2;
  let reloads = 0;
  const api = createReviewApi({
    request: (async (method: string) => {
      const document = { id: 'doc-1', title: 'Doc', version: hostRevision, revision: hostRevision };
      if (method === 'getDocumentSummaries') return [document];
      if (method === 'getTreeSnapshot')
        return { treeRevision: 1, documents: [document], nodes: [] };
      throw new Error(`unexpected ${method}`);
    }) as never,
  });
  const sync = createDocumentChangeSync({
    request: (method, args) => api.request(method as never, args as never) as Promise<unknown>,
    subscribe: () => () => {},
    getTarget: () => ({
      docId: 'doc-1',
      revision: surfaceRevision,
      reload: () => {
        reloads += 1;
        surfaceRevision = hostRevision;
      },
    }),
    delayMs: 10,
    maxDelayMs: 10,
    // No visibility listener is available outside a browser: this asserts that
    // the poll alone recovers the surface.
    isHidden: () => false,
  });
  sync.start();
  try {
    hostRevision = 3;
    await settle(80);
    assert.ok(reloads >= 1, 'the fallback poll must reach the surface through the validated API');
  } finally {
    // The fallback timer reschedules itself; a failed assertion must still
    // release it or the test process never exits.
    sync.stop();
  }
});

test('a surface reports recovery attempts that fail instead of hiding them', async () => {
  // A rejected sync call used to disappear here: the surface stopped updating and
  // nothing recorded why. Both snapshot calls must surface their failure.
  const failures: Array<{ operation: string; error: unknown }> = [];
  const sync = createDocumentChangeSync({
    request: async () => {
      throw Object.assign(new Error('contract drift'), { code: 'INVALID_INPUT' });
    },
    subscribe: () => () => {},
    getTarget: () => ({ docId: 'doc-1', revision: 1, reload: () => {} }),
    onFailure: (failure) => failures.push(failure),
    delayMs: 5,
    maxDelayMs: 5,
    isHidden: () => false,
  });
  sync.start();
  try {
    await settle(30);
  } finally {
    sync.stop();
  }
  assert.deepEqual(
    [...new Set(failures.map((failure) => failure.operation))].sort(),
    ['getDocumentSummaries', 'getTreeSnapshot'],
    'both recovery reads must report the failure that stopped them',
  );
  assert.equal(
    (failures[0]?.error as { code?: string }).code,
    'INVALID_INPUT',
    'the original failure must stay with the report',
  );
});

test('a surface reports a reload that cannot complete', async () => {
  const failures: Array<{ operation: string; error: unknown }> = [];
  const sync = createDocumentChangeSync({
    request: async () => ({}),
    getTarget: () => ({
      docId: 'doc-1',
      revision: 1,
      reload: async () => {
        throw Object.assign(new Error('unavailable'), { code: 'REQUEST_FAILED' });
      },
    }),
    onFailure: (failure) => failures.push(failure),
    debounceMs: 0,
    isHidden: () => false,
  });
  sync.start();
  try {
    await sync.deliver({ type: 'changed', documentId: 'doc-1', revision: 2 });
    await settle(0);
  } finally {
    sync.stop();
  }
  assert.deepEqual(
    failures.map((failure) => failure.operation),
    ['readDocument'],
    'a failed document reload must be reported as a readDocument failure',
  );
});

test('a confirmed feed stops the snapshot poll and a disconnect restores it', async () => {
  // The extension confirms its runtime message channel, so it can drop the poll
  // the same way the authenticated SSE transport does.
  let confirmStatus: ((state: string) => void) | undefined;
  let summaryCalls = 0;
  const sync = createDocumentChangeSync({
    request: async () => {
      summaryCalls += 1;
      return [{ id: 'doc-1', revision: 1 }];
    },
    subscribe: (_listener, onStatus) => {
      confirmStatus = onStatus;
      return () => {};
    },
    getTarget: () => ({ docId: 'doc-1', revision: 1, reload: () => {} }),
    delayMs: 10,
    maxDelayMs: 20,
    isHidden: () => false,
  });
  sync.start();
  try {
    assert.equal(typeof confirmStatus, 'function');
    confirmStatus?.('connected');
    await settle(60);
    assert.equal(summaryCalls, 0, 'a confirmed channel must not poll behind the user');

    confirmStatus?.('disconnected');
    await settle(60);
    assert.ok(summaryCalls > 0, 'a disconnected channel must resume the snapshot poll');
  } finally {
    sync.stop();
  }
});

test('a hidden surface ignores feed events until it is visible again', async () => {
  const reloads: string[] = [];
  let hidden = true;
  const sync = createDocumentChangeSync({
    request: async () => [{ id: 'doc-1', revision: 1 }],
    subscribe: () => () => {},
    getTarget: () => ({ docId: 'doc-1', revision: 4, reload: (id) => reloads.push(id) }),
    debounceMs: 0,
    isHidden: () => hidden,
  });
  sync.start();
  await sync.deliver({ type: 'changed', documentId: 'doc-1', revision: 8 });
  assert.deepEqual(reloads, [], 'a hidden surface must not apply changes behind the user');

  hidden = false;
  await sync.deliver({ type: 'changed', documentId: 'doc-1', revision: 8 });
  assert.deepEqual(reloads, ['doc-1']);
  sync.stop();
});

test('tree recovery uses one authoritative snapshot refresh after reconnect', async () => {
  let feed: ((event: ReviewChangeEvent) => void) | undefined;
  let refreshes = 0;
  let snapshot = {
    treeRevision: 9,
    nodes: [{ id: 'folder-new' }],
    documents: [{ id: 'doc-1', revision: 4 }],
  };
  const sync = createDocumentChangeSync({
    request: async (method) => {
      if (method === 'getDocumentSummaries') return [{ id: 'doc-1', revision: 4 }];
      if (method === 'getTreeSnapshot') return snapshot;
      throw new Error(`unexpected ${method}`);
    },
    subscribe: (listener) => {
      feed = listener;
      return () => {};
    },
    onListRefresh: async (tree) => {
      refreshes += 1;
      return tree?.documents;
    },
    getTarget: () => ({
      docId: 'doc-1',
      revision: 4,
      reload() {
        throw new Error('unchanged document should not reload');
      },
    }),
    debounceMs: 0,
    isHidden: () => false,
  });
  sync.start();
  assert.ok(feed);
  await feed({ type: 'reset', cursor: 12 });
  assert.equal(refreshes, 1);
  snapshot = { ...snapshot, treeRevision: 10 };
  await feed({ type: 'tree.changed', treeRevision: 10 });
  assert.equal(refreshes, 2);
  sync.stop();
});

test('both document surfaces mount the shared change sync through the session controller', async () => {
  const page = await readFile(
    new URL('../packages/review-ui/src/SpaceApp.tsx', import.meta.url),
    'utf8',
  );
  const sidebar = await readFile(
    new URL('../packages/review-ui/src/SpaceSidebar.tsx', import.meta.url),
    'utf8',
  );
  // The regression this guards: the page subscribed and the Sidebar tab did not.
  // Both now hand the subscription to the same React-independent controller.
  assert.match(page, /useSpaceReview\([\s\S]*?changeSync:\s*true/u);
  assert.match(sidebar, /useSpaceReview\([\s\S]*?changeSync:\s*true/u);
  assert.match(
    await readFile(
      new URL('../packages/review-ui/src/document-session-controller.ts', import.meta.url),
      'utf8',
    ),
    /createDocumentChangeSync\(/u,
  );
});

test('a proposal published by the service reaches an open surface', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-surface-sync-'));
  const services = createServices(home);
  const { space } = services;
  const reloads: string[] = [];
  let stop = () => {};
  try {
    const document = space.createDocument({ content: 'abc', operationId: 'create' });
    const revision = readDocument(space, document.id).revision ?? 0;
    const sync = createDocumentChangeSync({
      request: async () => [],
      // The host adapter forwards transport events; this mirrors that shape.
      subscribe: (listener) =>
        services.subscribeChanges((event) => {
          if (event.type !== 'changed') return;
          listener({
            type: 'changed',
            documentId: event.documentId,
            ...(typeof event.revision === 'number' ? { revision: event.revision } : {}),
            kinds: event.kinds,
          });
        }),
      getTarget: () => ({ docId: document.id, revision, reload: (id) => reloads.push(id) }),
      debounceMs: 0,
      isHidden: () => false,
    });
    sync.start();
    stop = () => sync.stop();
    space.propose({
      docId: document.id,
      baseVersion: 0,
      from: 0,
      to: 1,
      expected: 'a',
      replacement: 'A',
      operationId: 'proposal',
    });
    await settle(5);
    assert.deepEqual(
      reloads,
      [document.id],
      'a committed proposal must reach the surface showing the document',
    );
    assert.equal(readDocument(space, document.id).revision, revision + 1);
    sync.stop();
  } finally {
    stop();
    services.close();
    rmSync(home, { recursive: true, force: true });
  }
});
