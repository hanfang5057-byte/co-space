import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDocumentSessionController,
  type DocumentSessionController,
  type DocumentSessionControllerOptions,
  type DocumentSessionEnvironment,
} from '../packages/review-ui/src/document-session-controller.ts';
import {
  selectBusy,
  selectComments,
  selectDocument,
  selectEditDirty,
  selectEditSaveError,
  selectEditSaveState,
  selectEditing,
  selectError,
  selectRemoteFailure,
  selectRemoteVersion,
  selectSyncError,
  type DocumentSessionSnapshot,
} from '../packages/review-ui/src/document-session-state.ts';
import {
  cloneDocument,
  commentFixture,
  deferred,
  documentFixture,
  FakeReviewServer,
  type Deferred,
} from './support/review-session-fixture.ts';
import type { ReviewDocument } from '../packages/adapter-contract/src/index.ts';

const microtasks = async (rounds = 20): Promise<void> => {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
};

const summaryFor = (revision: number) => ({
  id: 'doc-1',
  title: 'Document doc-1',
  version: 0,
  revision,
  createdAt: null,
  updatedAt: null,
});

const defaultEnvironment: DocumentSessionEnvironment = {
  sessionId: null,
  canCopy: false,
  canSend: false,
  canCreate: false,
  conversation: null,
};

function makeController(
  server: FakeReviewServer,
  overrides: Partial<DocumentSessionControllerOptions> = {},
): DocumentSessionController {
  let id = 0;
  const controller = createDocumentSessionController({
    review: server.api(),
    getEnvironment: () => defaultEnvironment,
    requestId: () => `op-${++id}`,
    autosaveDelayMs: 0,
    ...overrides,
  });
  return controller;
}

function readQueue(server: FakeReviewServer): Array<Deferred<ReviewDocument | null>> {
  const reads: Array<Deferred<ReviewDocument | null>> = [];
  server.on('readDocument', () => {
    const next = deferred<ReviewDocument | null>();
    reads.push(next);
    return next.promise;
  });
  return reads;
}

function oneDocument(server: FakeReviewServer, document: ReviewDocument): void {
  server.on('readDocument', () => cloneDocument(document));
}

test('the controller loads a document, publishes immutable snapshots and releases subscriptions', async () => {
  const server = new FakeReviewServer();
  const document = documentFixture({ id: 'doc-1', content: 'hello' });
  oneDocument(server, document);
  const controller = makeController(server);
  const seen: DocumentSessionSnapshot[] = [];
  const unsubscribe = controller.subscribe(() => seen.push(controller.getSnapshot()));
  assert.equal(controller.getSnapshot().load.status, 'idle');

  await controller.openDocument('doc-1');
  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.load.status, 'ready');
  assert.equal(selectDocument(snapshot)?.content, 'hello');
  assert.ok(Object.isFrozen(snapshot));
  assert.ok(Object.isFrozen(selectDocument(snapshot)));
  assert.throws(() => {
    (selectDocument(snapshot) as { content: string }).content = 'tampered';
  }, TypeError);
  assert.ok(seen.length >= 2, 'loading and ready snapshots must be published');
  assert.notEqual(seen[0], seen.at(-1));

  const beforeUnsubscribe = seen.length;
  unsubscribe();
  await controller.reload();
  assert.equal(seen.length, beforeUnsubscribe, 'unsubscribed listeners must not be called');

  const final = controller.getSnapshot();
  controller.dispose();
  const afterDispose = controller.getSnapshot();
  assert.equal(afterDispose, final, 'dispose must not publish');
  await controller.openDocument(null);
  assert.equal(controller.getSnapshot(), final, 'a disposed controller ignores calls');
  assert.equal(server.callsOf('readDocument').length, 2);
});

test('document switching A to B keeps B when A resolves last', async () => {
  const server = new FakeReviewServer();
  const reads = readQueue(server);
  const controller = makeController(server);
  const first = controller.openDocument('doc-a');
  const second = controller.openDocument('doc-b');
  assert.equal(reads.length, 2);
  reads[1]!.resolve(documentFixture({ id: 'doc-b', content: 'B' }));
  await second;
  reads[0]!.resolve(documentFixture({ id: 'doc-a', content: 'A' }));
  await first;
  assert.equal(controller.getSnapshot().docId, 'doc-b');
  assert.equal(selectDocument(controller.getSnapshot())?.content, 'B');
  assert.equal(controller.getSnapshot().load.status, 'ready');
  controller.dispose();
});

test('A to B to A ignores the first A response even when it resolves last', async () => {
  const server = new FakeReviewServer();
  const reads = readQueue(server);
  const controller = makeController(server);
  const firstA = controller.openDocument('doc-a');
  const toB = controller.openDocument('doc-b');
  const secondA = controller.openDocument('doc-a');
  assert.equal(reads.length, 3);
  reads[2]!.resolve(documentFixture({ id: 'doc-a', revision: 5, content: 'A latest' }));
  await secondA;
  assert.equal(selectDocument(controller.getSnapshot())?.content, 'A latest');
  reads[0]!.resolve(documentFixture({ id: 'doc-a', revision: 2, content: 'A stale' }));
  reads[1]!.resolve(documentFixture({ id: 'doc-b', revision: 1, content: 'B stale' }));
  await Promise.all([firstA, toB]);
  assert.equal(selectDocument(controller.getSnapshot())?.content, 'A latest');
  assert.equal(controller.getSnapshot().load.status, 'ready');
  controller.dispose();
});

test('two refreshes of the same document accept only the latest request', async () => {
  const server = new FakeReviewServer();
  const document = documentFixture({ id: 'doc-1', revision: 1, content: 'one' });
  oneDocument(server, document);
  const controller = makeController(server);
  await controller.openDocument('doc-1');
  const reads = readQueue(server);
  const first = controller.reload();
  const second = controller.reload();
  assert.equal(reads.length, 2);
  reads[1]!.resolve(documentFixture({ id: 'doc-1', revision: 3, content: 'three' }));
  await second;
  reads[0]!.resolve(documentFixture({ id: 'doc-1', revision: 2, content: 'two' }));
  await first;
  assert.equal(selectDocument(controller.getSnapshot())?.revision, 3);
  assert.equal(selectDocument(controller.getSnapshot())?.content, 'three');
  controller.dispose();
});

test('saves are serial, keep edits made during saving, and use a new operation id per content intent', async () => {
  const server = new FakeReviewServer();
  let current = documentFixture({ id: 'doc-1', version: 0, revision: 1, content: 'base' });
  server.on('readDocument', () => cloneDocument(current));
  const updates: Array<{
    baseVersion: number;
    content: string;
    operationId: string;
    deferred: Deferred<{ id: string; version: number; content: string }>;
  }> = [];
  server.on('updateDocument', (input) => {
    const next = deferred<{ id: string; version: number; content: string }>();
    updates.push({
      baseVersion: input.baseVersion,
      content: input.content,
      operationId: input.operationId,
      deferred: next,
    });
    return next.promise;
  });
  const controller = makeController(server);
  await controller.openDocument('doc-1');
  assert.equal(controller.startEditing(), true);
  controller.updateDraft('edited once');
  assert.equal(selectEditing(controller.getSnapshot()), true);
  assert.equal(selectEditDirty(controller.getSnapshot()), true);

  const save = controller.saveDraft();
  const duplicate = controller.saveDraft();
  assert.equal(save, duplicate, 'a duplicate save must join the running loop');
  await microtasks();
  assert.equal(updates.length, 1);
  assert.equal(updates[0]!.content, 'edited once');
  assert.equal(updates[0]!.operationId, 'op-1');
  assert.equal(updates[0]!.baseVersion, 0);
  assert.equal(
    selectBusy(controller.getSnapshot()),
    false,
    'saves are tracked separately from actions',
  );
  assert.equal(selectEditSaveState(controller.getSnapshot()), 'saving');

  controller.updateDraft('edited twice');
  current = documentFixture({ id: 'doc-1', version: 1, revision: 2, content: 'edited once' });
  updates[0]!.deferred.resolve({ id: 'doc-1', version: 1, content: 'edited once' });
  await microtasks();
  assert.equal(updates.length, 2);
  assert.equal(updates[1]!.content, 'edited twice');
  assert.equal(updates[1]!.baseVersion, 1);
  assert.notEqual(updates[1]!.operationId, updates[0]!.operationId);
  current = documentFixture({ id: 'doc-1', version: 2, revision: 3, content: 'edited twice' });
  updates[1]!.deferred.resolve({ id: 'doc-1', version: 2, content: 'edited twice' });
  assert.equal(await save, true);
  await microtasks();
  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.draft.status === 'open' ? snapshot.draft.baseVersion : 0, 2);
  assert.equal(snapshot.draft.status === 'open' ? snapshot.draft.content : '', 'edited twice');
  assert.equal(selectEditDirty(snapshot), false);
  assert.equal(selectEditSaveState(snapshot), 'saved');
  assert.equal(updates.length, 2, 'no duplicate update was submitted');
  controller.dispose();
});

test('a failed save keeps the draft and retries with the same operation id until the intent changes', async () => {
  const server = new FakeReviewServer();
  let current = documentFixture({ id: 'doc-1', version: 0 });
  server.on('readDocument', () => cloneDocument(current));
  const attempts: Array<{
    operationId: string;
    deferred: Deferred<{ id: string; version: number; content: string }>;
  }> = [];
  server.on('updateDocument', (input) => {
    const next = deferred<{ id: string; version: number; content: string }>();
    attempts.push({ operationId: input.operationId, deferred: next });
    return next.promise;
  });
  const controller = makeController(server);
  await controller.openDocument('doc-1');
  controller.startEditing();
  controller.updateDraft('my draft');
  const failed = controller.saveDraft({ showError: true });
  await microtasks();
  attempts[0]!.deferred.reject(Object.assign(new Error('offline'), { code: 'REQUEST_FAILED' }));
  await assert.rejects(failed, /offline/);
  let snapshot = controller.getSnapshot();
  assert.equal(snapshot.draft.status === 'open' ? snapshot.draft.content : '', 'my draft');
  assert.equal(selectEditSaveState(snapshot), 'error');
  assert.equal(selectEditSaveError(snapshot)?.code, 'REQUEST_FAILED');

  const retry = controller.saveDraft();
  await microtasks();
  assert.equal(attempts.length, 2);
  assert.equal(attempts[1]!.operationId, attempts[0]!.operationId);
  attempts[1]!.deferred.resolve({ id: 'doc-1', version: 1, content: 'my draft' });
  current = documentFixture({ id: 'doc-1', version: 1, revision: 2, content: 'my draft' });
  assert.equal(await retry, true);
  snapshot = controller.getSnapshot();
  assert.equal(selectEditSaveState(snapshot), 'saved');
  assert.equal(selectEditSaveError(snapshot), null);
  controller.dispose();
});

test('a clearly rejected save creates a new operation id on the next user attempt', async () => {
  const server = new FakeReviewServer();
  let current = documentFixture({ id: 'doc-1', version: 0 });
  server.on('readDocument', () => cloneDocument(current));
  const seen: string[] = [];
  let attempt = 0;
  server.on('updateDocument', (input) => {
    seen.push(input.operationId);
    attempt += 1;
    if (attempt === 1)
      throw Object.assign(new Error('version conflict'), { code: 'VERSION_CONFLICT' });
    return { id: 'doc-1', version: 1, content: input.content };
  });
  const controller = makeController(server);
  await controller.openDocument('doc-1');
  controller.startEditing();
  controller.updateDraft('draft');
  await assert.rejects(controller.saveDraft(), /version conflict/);
  current = documentFixture({ id: 'doc-1', version: 1, revision: 2, content: 'draft' });
  assert.equal(await controller.saveDraft(), true);
  assert.equal(seen.length, 2);
  assert.notEqual(seen[0], seen[1]);
  controller.dispose();
});

test('a reload received while a draft is dirty cannot overwrite the draft', async () => {
  const server = new FakeReviewServer();
  const initial = documentFixture({ id: 'doc-1', version: 1, content: 'base' });
  oneDocument(server, initial);
  const controller = makeController(server);
  await controller.openDocument('doc-1');
  controller.startEditing();
  controller.updateDraft('my local edit');
  const reads = readQueue(server);
  const refreshing = controller.reload();
  reads[0]!.resolve(
    documentFixture({ id: 'doc-1', version: 2, revision: 2, content: 'remote content' }),
  );
  await refreshing;
  let snapshot = controller.getSnapshot();
  assert.equal(snapshot.draft.status === 'open' ? snapshot.draft.content : '', 'my local edit');
  assert.equal(selectRemoteVersion(snapshot), 2);
  controller.keepEditDraft();
  snapshot = controller.getSnapshot();
  assert.equal(selectRemoteVersion(snapshot), 2);
  assert.equal(
    snapshot.draft.status === 'open' ? snapshot.draft.remote?.content : null,
    'remote content',
  );
  assert.equal(snapshot.draft.status === 'open' ? snapshot.draft.dismissedRemoteVersion : null, 2);
  assert.equal(snapshot.draft.status === 'open' ? snapshot.draft.content : '', 'my local edit');
  // Keeping the draft does not close the comparison path; a later explicit
  // reload still replaces it only after the caller confirms.
  const discarding = controller.discardEditDraftAndReload();
  await microtasks();
  reads[1]!.resolve(
    documentFixture({ id: 'doc-1', version: 2, revision: 2, content: 'remote content' }),
  );
  assert.equal(await discarding, true);
  assert.equal(selectDocument(controller.getSnapshot())?.content, 'remote content');
  assert.equal(selectRemoteVersion(controller.getSnapshot()), null);
  controller.dispose();
});

test('a failed load-latest attempt keeps the unsaved draft intact and reportable', async () => {
  const server = new FakeReviewServer();
  const initial = documentFixture({ id: 'doc-1', version: 1, content: 'base' });
  oneDocument(server, initial);
  const controller = makeController(server);
  await controller.openDocument('doc-1');
  controller.startEditing();
  controller.updateDraft('my local edit');
  server.on('readDocument', () => {
    throw Object.assign(new Error('offline'), { code: 'REQUEST_FAILED' });
  });
  assert.equal(await controller.discardEditDraftAndReload(), false);
  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.draft.status === 'open' ? snapshot.draft.content : '', 'my local edit');
  assert.equal(selectEditDirty(snapshot), true);
  assert.equal(selectSyncError(snapshot)?.code, 'REQUEST_FAILED');
  controller.dispose();
});

test('a stale refresh response cannot roll back a successfully saved content', async () => {
  const server = new FakeReviewServer();
  let current = documentFixture({ id: 'doc-1', version: 0, revision: 1, content: 'base' });
  server.on('readDocument', () => cloneDocument(current));
  const controller = makeController(server);
  await controller.openDocument('doc-1');
  const reads = readQueue(server);
  const oldRefresh = controller.reload();
  controller.startEditing();
  controller.updateDraft('saved content');
  const update = deferred<{ id: string; version: number; content: string }>();
  server.on('updateDocument', () => update.promise);
  const save = controller.saveDraft();
  await microtasks();
  current = documentFixture({ id: 'doc-1', version: 1, revision: 3, content: 'saved content' });
  update.resolve({ id: 'doc-1', version: 1, content: 'saved content' });
  await save;
  await microtasks();
  assert.equal(reads.length, 2, 'the successful save must start its own refresh');
  // Resolve the refresh that started before the save with older remote content.
  reads[0]!.resolve(
    documentFixture({ id: 'doc-1', version: 2, revision: 2, content: 'stale remote' }),
  );
  await microtasks();
  assert.equal(
    selectDocument(controller.getSnapshot())?.content,
    'saved content',
    'stale refresh was ignored',
  );
  reads[1]!.resolve(
    documentFixture({ id: 'doc-1', version: 1, revision: 3, content: 'saved content' }),
  );
  await microtasks();
  await oldRefresh;
  assert.equal(selectDocument(controller.getSnapshot())?.content, 'saved content');
  assert.equal(selectDocument(controller.getSnapshot())?.revision, 3);
  controller.dispose();
});

test('a save that outlives a document switch cannot touch the next document', async () => {
  const server = new FakeReviewServer();
  const reads = readQueue(server);
  server.on('updateDocument', () => update.promise);
  const update = deferred<{ id: string; version: number; content: string }>();
  const controller = makeController(server);
  const openA = controller.openDocument('doc-a');
  reads[0]!.resolve(documentFixture({ id: 'doc-a', version: 0, content: 'A' }));
  await openA;
  controller.startEditing();
  controller.updateDraft('A edited');
  const save = controller.saveDraft();
  await microtasks();
  assert.equal(server.callsOf('updateDocument').length, 1);
  const openB = controller.openDocument('doc-b');
  reads[1]!.resolve(documentFixture({ id: 'doc-b', version: 0, content: 'B' }));
  await openB;
  update.resolve({ id: 'doc-a', version: 1, content: 'A edited' });
  assert.equal(await save, false);
  await microtasks();
  assert.equal(selectDocument(controller.getSnapshot())?.id, 'doc-b');
  assert.equal(selectDocument(controller.getSnapshot())?.content, 'B');
  assert.equal(controller.getSnapshot().draft.status, 'closed');
  assert.equal(server.callsOf('updateDocument').length, 1);
  assert.equal(server.callsOf('readDocument').length, 2, 'stale save must not reload the new doc');
  controller.dispose();
});

test('comment and decision responses that finish after a switch are ignored', async () => {
  const server = new FakeReviewServer();
  const reads = readQueue(server);
  const createComment = deferred<{
    id: string;
    docId: string;
    quote: string;
    body: string;
    anchor: { from: number; to: number; version: number };
    status: 'pending';
    createdAt: string;
  }>();
  server.on('createComment', () => createComment.promise);
  const controller = makeController(server);
  const openA = controller.openDocument('doc-a');
  reads[0]!.resolve(documentFixture({ id: 'doc-a', version: 0, content: 'A' }));
  await openA;
  const adding = controller.addComment({
    quote: 'hello',
    body: 'check this',
    anchor: { from: 0, to: 5, version: 0 },
  });
  await microtasks();
  assert.equal(server.callsOf('createComment').length, 1);
  const openB = controller.openDocument('doc-b');
  reads[1]!.resolve(documentFixture({ id: 'doc-b', version: 0, content: 'B' }));
  await openB;
  createComment.resolve({
    id: 'comment-1',
    docId: 'doc-a',
    quote: 'hello',
    body: 'check this',
    anchor: { from: 0, to: 5, version: 0 },
    status: 'pending',
    createdAt: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(await adding, null);
  await microtasks();
  assert.equal(selectDocument(controller.getSnapshot())?.id, 'doc-b');
  assert.equal(selectDocument(controller.getSnapshot())?.content, 'B');
  assert.equal(selectComments(controller.getSnapshot()).length, 0);
  assert.equal(selectBusy(controller.getSnapshot()), false);
  assert.equal(server.callsOf('readDocument').length, 2);
  controller.dispose();
});

test('a decision finishing after a switch cannot publish the old document snapshot', async () => {
  const server = new FakeReviewServer();
  const reads = readQueue(server);
  server.on('decide', () => decision.promise);
  const decision = deferred<{
    id: string;
    status: 'accepted';
    version: number;
    content: string;
    revision: number;
    document: ReviewDocument;
  }>();
  const controller = makeController(server);
  const openA = controller.openDocument('doc-a');
  reads[0]!.resolve(
    documentFixture({
      id: 'doc-a',
      version: 0,
      revision: 1,
      content: 'A',
    }),
  );
  await openA;
  const deciding = controller.decide('suggestion-a', 'accept');
  await microtasks();
  const openB = controller.openDocument('doc-b');
  reads[1]!.resolve(documentFixture({ id: 'doc-b', version: 0, revision: 1, content: 'B' }));
  await openB;
  decision.resolve({
    id: 'suggestion-a',
    status: 'accepted',
    version: 1,
    content: 'A accepted',
    revision: 2,
    document: documentFixture({
      id: 'doc-a',
      version: 1,
      revision: 2,
      content: 'A accepted',
    }),
  });
  assert.equal(await deciding, null);
  assert.equal(selectDocument(controller.getSnapshot())?.id, 'doc-b');
  assert.equal(selectDocument(controller.getSnapshot())?.content, 'B');
  controller.dispose();
});

test('a decision publishes its authoritative snapshot unless the revision is older', async () => {
  const server = new FakeReviewServer();
  server.on('readDocument', () =>
    documentFixture({ id: 'doc-1', version: 0, revision: 1, content: 'start' }),
  );
  const controller = makeController(server);
  await controller.openDocument('doc-1');
  const decidedDocument = documentFixture({
    id: 'doc-1',
    version: 1,
    revision: 2,
    content: 'accepted',
    suggestions: [],
  });
  server.on('decide', () => ({
    id: 'suggestion-1',
    status: 'accepted',
    version: 1,
    content: 'accepted',
    revision: 2,
    document: decidedDocument,
  }));
  await controller.decide('suggestion-1', 'accept');
  assert.equal(selectDocument(controller.getSnapshot())?.content, 'accepted');
  assert.equal(selectDocument(controller.getSnapshot())?.revision, 2);
  assert.equal(server.callsOf('readDocument').length, 1, 'accepted snapshot avoids a reload');
  server.on('decide', () => ({
    id: 'suggestion-1',
    status: 'accepted',
    version: 1,
    content: 'older',
    revision: 1,
    document: documentFixture({ id: 'doc-1', version: 1, revision: 1, content: 'older' }),
  }));
  await controller.decide('suggestion-1', 'accept');
  assert.equal(selectDocument(controller.getSnapshot())?.content, 'accepted');
  controller.dispose();
});

test('pressing the same decision twice produces one request and one operation intent', async () => {
  const server = new FakeReviewServer();
  server.on('readDocument', () =>
    documentFixture({ id: 'doc-1', version: 0, revision: 1, content: 'start' }),
  );
  const decide = deferred<{
    id: string;
    status: 'accepted';
    version: number;
    document: ReviewDocument;
  }>();
  server.on('decide', () => decide.promise);
  const controller = makeController(server);
  await controller.openDocument('doc-1');
  const first = controller.decide('suggestion-1', 'accept');
  const second = controller.decide('suggestion-1', 'accept');
  await microtasks();
  assert.equal(server.callsOf('decide').length, 1);
  decide.resolve({
    id: 'suggestion-1',
    status: 'accepted',
    version: 1,
    document: documentFixture({ id: 'doc-1', version: 1, revision: 2, content: 'accepted' }),
  });
  assert.equal(await first, await second);
  assert.equal(server.callsOf('decide').length, 1);
  assert.equal(selectBusy(controller.getSnapshot()), false);
  controller.dispose();
});

test('retrying an uncertain decision keeps the operation id and a definite failure starts a new intent', async () => {
  const server = new FakeReviewServer();
  server.on('readDocument', () =>
    documentFixture({ id: 'doc-1', version: 0, revision: 1, content: 'start' }),
  );
  const ids: string[] = [];
  let attempt = 0;
  server.on('decide', (input) => {
    ids.push(input.operationId);
    attempt += 1;
    if (attempt === 1) throw Object.assign(new Error('timeout'), { code: 'REQUEST_FAILED' });
    if (attempt === 2) throw Object.assign(new Error('conflict'), { code: 'VERSION_CONFLICT' });
    return {
      id: input.suggestionId,
      status: 'accepted',
      version: 1,
      document: documentFixture({ id: 'doc-1', version: 1, revision: 2, content: 'accepted' }),
    };
  });
  const controller = makeController(server);
  await controller.openDocument('doc-1');
  assert.equal(await controller.decide('suggestion-1', 'accept'), null);
  assert.equal(selectError(controller.getSnapshot())?.code, 'REQUEST_FAILED');
  await controller.decide('suggestion-1', 'accept');
  assert.equal(selectError(controller.getSnapshot())?.code, 'VERSION_CONFLICT');
  await controller.decide('suggestion-1', 'accept');
  assert.equal(ids.length, 3);
  assert.equal(ids[1], ids[0], 'an uncertain result must replay with the same operation id');
  assert.notEqual(ids[2], ids[1], 'a definite rejection is a new user intent');
  assert.equal(selectError(controller.getSnapshot()), null);
  controller.dispose();
});

test('sending deduplicates clicks, records unknown results without error, and retries explicitly with a new operation id', async () => {
  const server = new FakeReviewServer();
  let current = documentFixture({
    id: 'doc-1',
    version: 0,
    revision: 1,
    content: 'hello world',
    comments: [commentFixture({ id: 'comment-1', status: 'pending' })],
  });
  server.on('readDocument', () => cloneDocument(current));
  const requests: Array<{
    requestId: string;
    commentIds: string[];
    deferred: Deferred<{ requestId: string; status: string; conversationId: string }>;
  }> = [];
  const environment: DocumentSessionEnvironment = {
    ...defaultEnvironment,
    sessionId: 'session-1',
    canSend: true,
    conversation: {
      send: (request) => {
        const next = deferred<{ requestId: string; status: string; conversationId: string }>();
        requests.push({
          requestId: request.requestId,
          commentIds: request.commentIds,
          deferred: next,
        });
        return next.promise;
      },
    },
  };
  const controller = makeController(server, { getEnvironment: () => environment });
  await controller.openDocument('doc-1');
  const first = controller.sendComments('current');
  const duplicate = controller.sendComments('current');
  await microtasks();
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]!.commentIds, ['comment-1']);
  current = documentFixture({
    id: 'doc-1',
    version: 0,
    revision: 2,
    content: 'hello world',
    comments: [commentFixture({ id: 'comment-1', status: 'unknown' })],
  });
  requests[0]!.deferred.resolve({
    requestId: requests[0]!.requestId,
    status: 'unknown',
    conversationId: 'session-1',
  });
  await first;
  await duplicate;
  await microtasks();
  assert.equal(selectError(controller.getSnapshot()), null, 'unknown is not a definite failure');
  assert.equal(selectComments(controller.getSnapshot())[0]?.status, 'unknown');
  assert.equal(requests.length, 1, 'unknown must not trigger an automatic resend');
  assert.equal(selectBusy(controller.getSnapshot()), false);

  const retry = controller.sendComments('current');
  await microtasks();
  assert.equal(requests.length, 2);
  assert.notEqual(requests[1]!.requestId, requests[0]!.requestId);
  current = documentFixture({
    id: 'doc-1',
    version: 0,
    revision: 3,
    content: 'hello world',
    comments: [commentFixture({ id: 'comment-1', status: 'sent' })],
  });
  requests[1]!.deferred.resolve({
    requestId: requests[1]!.requestId,
    status: 'sent',
    conversationId: 'session-1',
  });
  await retry;
  await microtasks();
  assert.equal(selectComments(controller.getSnapshot())[0]?.status, 'sent');
  controller.dispose();
});

test('a failed send keeps the pending comment and is retried only when called explicitly', async () => {
  const server = new FakeReviewServer();
  oneDocument(
    server,
    documentFixture({
      id: 'doc-1',
      content: 'hello world',
      comments: [commentFixture({ id: 'comment-1', status: 'pending' })],
    }),
  );
  let attempts = 0;
  const environment: DocumentSessionEnvironment = {
    ...defaultEnvironment,
    sessionId: 'session-1',
    canSend: true,
    conversation: {
      send: () => {
        attempts += 1;
        throw Object.assign(new Error('conversation unavailable'), { code: 'UNAVAILABLE' });
      },
    },
  };
  const controller = makeController(server, { getEnvironment: () => environment });
  await controller.openDocument('doc-1');
  assert.equal(await controller.sendComments('current'), null);
  await microtasks();
  assert.equal(attempts, 1);
  assert.equal(selectError(controller.getSnapshot())?.code, 'UNAVAILABLE');
  assert.equal(selectComments(controller.getSnapshot())[0]?.status, 'pending');
  assert.equal(attempts, 1, 'a failed send is not retried automatically');
  controller.dismissError();
  assert.equal(selectError(controller.getSnapshot()), null);
  controller.dispose();
});

test('the change feed reloads newer revisions, ignores duplicates, and recovers after reset', async () => {
  const server = new FakeReviewServer();
  let current = documentFixture({ id: 'doc-1', revision: 1, content: 'one' });
  let summaryRevision = 1;
  let treeRevision = 1;
  server.on('readDocument', () => cloneDocument(current));
  server.on('getDocumentSummaries', () => [summaryFor(summaryRevision)]);
  server.on('getTreeSnapshot', () => ({
    treeRevision,
    documents: [summaryFor(summaryRevision)],
    nodes: [],
  }));
  const listRefreshes: Array<number | undefined> = [];
  const controller = makeController(server, {
    enableChangeSync: true,
    changeSync: { debounceMs: 0, isHidden: () => false },
    onListRefresh: async () => {
      listRefreshes.push(summaryRevision);
      return [{ id: 'doc-1', revision: summaryRevision }];
    },
  });
  try {
    await controller.openDocument('doc-1');
    const readsAfterOpen = server.callsOf('readDocument').length;
    summaryRevision = 2;
    current = documentFixture({ id: 'doc-1', revision: 2, content: 'two' });
    await controller.handleChangeEvent({
      type: 'changed',
      documentId: 'doc-1',
      revision: 2,
      kinds: ['document.changed'],
    });
    await microtasks();
    assert.equal(server.callsOf('readDocument').length, readsAfterOpen + 1);
    assert.equal(selectDocument(controller.getSnapshot())?.content, 'two');

    await controller.handleChangeEvent({
      type: 'changed',
      documentId: 'doc-1',
      revision: 2,
      kinds: ['document.changed'],
    });
    await microtasks();
    assert.equal(
      server.callsOf('readDocument').length,
      readsAfterOpen + 1,
      'a duplicate event with the applied revision must not reload again',
    );

    summaryRevision = 3;
    current = documentFixture({ id: 'doc-1', revision: 3, content: 'three' });
    treeRevision = 2;
    await controller.handleChangeEvent({ type: 'reset', cursor: 5 });
    await microtasks();
    assert.equal(selectDocument(controller.getSnapshot())?.content, 'three');
    assert.ok(
      listRefreshes.length >= 1,
      'reset refreshes the list from the authoritative snapshot',
    );

    summaryRevision = 4;
    current = documentFixture({ id: 'doc-1', revision: 4, content: 'four' });
    treeRevision = 3;
    server.setStatus('connected');
    await controller.handleChangeEvent({ type: 'tree.changed', treeRevision: 3 });
    await microtasks();
    assert.equal(selectDocument(controller.getSnapshot())?.content, 'four');
    assert.ok(server.subscriberCount() >= 1, 'the controller owns the change subscription');
  } finally {
    controller.dispose();
  }
  assert.equal(server.subscriberCount(), 0, 'dispose releases the change subscription');
});

test('a remote deletion keeps the draft until the user explicitly discards it', async () => {
  const server = new FakeReviewServer();
  let current: ReviewDocument | null = documentFixture({
    id: 'doc-1',
    version: 0,
    content: 'base',
  });
  server.on('readDocument', () => (current ? cloneDocument(current) : null));
  const deleted: string[] = [];
  const controller = makeController(server, {
    onDocumentDeleted: (id) => deleted.push(id),
  });
  await controller.openDocument('doc-1');
  controller.startEditing();
  controller.updateDraft('unsaved');
  current = null;
  assert.equal(await controller.reload(), null);
  await microtasks();
  let snapshot = controller.getSnapshot();
  assert.equal(snapshot.load.status, 'ready');
  assert.equal(snapshot.draft.status, 'open');
  assert.equal(snapshot.draft.status === 'open' ? snapshot.draft.content : '', 'unsaved');
  assert.equal(
    snapshot.draft.status === 'open' ? snapshot.draft.remoteFailure?.code : '',
    'DOCUMENT_NOT_FOUND',
  );
  assert.deepEqual(deleted, [], 'a protected draft must not navigate away by itself');
  assert.equal(selectError(snapshot), null);

  // Only the explicit discard closes the protected draft and surfaces the
  // deleted document state.
  assert.equal(await controller.discardEditDraftAndReload(), true);
  await microtasks();
  snapshot = controller.getSnapshot();
  assert.equal(snapshot.load.status, 'error');
  assert.equal(
    snapshot.load.status === 'error' ? snapshot.load.error.code : '',
    'DOCUMENT_NOT_FOUND',
  );
  assert.equal(snapshot.draft.status, 'closed');
  assert.deepEqual(deleted, ['doc-1']);
  controller.dispose();
});

test('a failed remote refresh keeps the draft local and can be discarded without deleting the document', async () => {
  const server = new FakeReviewServer();
  const current = documentFixture({ id: 'doc-1', version: 0, content: 'base' });
  server.on('readDocument', () => cloneDocument(current));
  const controller = makeController(server);
  await controller.openDocument('doc-1');
  controller.startEditing();
  controller.updateDraft('unsaved');
  server.on('readDocument', () => {
    throw Object.assign(new Error('offline'), { code: 'REQUEST_FAILED' });
  });
  await assert.rejects(controller.reload(), /offline/);
  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.draft.status === 'open' ? snapshot.draft.content : '', 'unsaved');
  assert.equal(selectRemoteFailure(snapshot)?.code, 'REQUEST_FAILED');
  assert.equal(selectSyncError(snapshot)?.code, 'REQUEST_FAILED');
  assert.equal(selectDocument(snapshot)?.content, 'base');
  assert.equal(controller.discardEditDraft(), true);
  assert.equal(controller.getSnapshot().draft.status, 'closed');
  assert.equal(selectDocument(controller.getSnapshot())?.content, 'base');
  controller.dispose();
});

test('dispose ignores a pending load and pending save without publishing again', async () => {
  const server = new FakeReviewServer();
  const reads = readQueue(server);
  const controller = makeController(server);
  let notifications = 0;
  controller.subscribe(() => (notifications += 1));
  const opening = controller.openDocument('doc-1');
  await microtasks();
  const beforeDispose = controller.getSnapshot();
  const notificationsBefore = notifications;
  controller.dispose();
  reads[0]!.resolve(documentFixture({ id: 'doc-1', content: 'late' }));
  await opening;
  await microtasks();
  assert.equal(controller.getSnapshot(), beforeDispose);
  assert.equal(notifications, notificationsBefore);
  assert.equal(controller.getSnapshot().load.status, 'loading');

  const saveServer = new FakeReviewServer();
  oneDocument(saveServer, documentFixture({ id: 'doc-1', content: 'base' }));
  const update = deferred<{ id: string; version: number; content: string }>();
  saveServer.on('updateDocument', () => update.promise);
  const saveController = makeController(saveServer);
  await saveController.openDocument('doc-1');
  saveController.startEditing();
  saveController.updateDraft('draft');
  const saving = saveController.saveDraft();
  await microtasks();
  const saveSnapshot = saveController.getSnapshot();
  saveController.dispose();
  update.resolve({ id: 'doc-1', version: 1, content: 'draft' });
  assert.equal(await saving, false);
  await microtasks();
  assert.equal(saveController.getSnapshot(), saveSnapshot);
});

test('a disposed controller refuses new subscriptions and calls', async () => {
  const server = new FakeReviewServer();
  oneDocument(server, documentFixture({ id: 'doc-1' }));
  const controller = makeController(server);
  await controller.openDocument('doc-1');
  controller.dispose();
  let called = 0;
  const unsubscribe = controller.subscribe(() => (called += 1));
  unsubscribe();
  const snapshot = controller.getSnapshot();
  assert.equal(await controller.decide('suggestion-1', 'accept'), null);
  assert.equal(await controller.deleteComment('comment-1'), false);
  assert.equal(
    await controller.addComment({ quote: 'q', body: 'b', anchor: { from: 0, to: 1, version: 0 } }),
    null,
  );
  assert.equal(controller.getSnapshot(), snapshot);
  assert.equal(called, 0);
});
