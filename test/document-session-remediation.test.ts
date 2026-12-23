import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createDocumentSessionController,
  type DocumentSessionController,
} from '../packages/review-ui/src/document-session-controller.ts';
import {
  acceptDocumentSnapshot,
  beginDraftSave,
  clearDraftSaveError,
  createDocumentSessionState,
  finishDraftSaveFailure,
  finishDraftSaveSuccess,
  openDocumentState,
  selectComments,
  selectDocument,
  selectError,
  sessionStateViolations,
  startEditingState,
  toSessionError,
  updateDraftState,
  type DocumentSessionSnapshot,
  type SessionError,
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

const microtasks = async (rounds = 30): Promise<void> => {
  for (let index = 0; index < rounds; index += 1) await Promise.resolve();
};

type ExtendedSnapshot = DocumentSessionSnapshot & {
  syncError?: SessionError | null;
  versionWatermark?: number;
};

function makeController(
  server: FakeReviewServer,
  overrides: Partial<Parameters<typeof createDocumentSessionController>[0]> = {},
): DocumentSessionController {
  let id = 0;
  return createDocumentSessionController({
    review: server.api(),
    getEnvironment: () => ({
      sessionId: null,
      canCopy: false,
      canSend: false,
      canCreate: false,
      conversation: null,
    }),
    requestId: () => `op-${++id}`,
    autosaveDelayMs: 0,
    ...overrides,
  });
}

function read(doc: ReviewDocument | null): ReviewDocument | null {
  return doc === null ? null : cloneDocument(doc);
}

test('editing after a failed save clears the old save error and keeps valid state', () => {
  let state = createDocumentSessionState();
  state = openDocumentState(state, 'doc-1');
  state = acceptDocumentSnapshot(state, {
    docId: 'doc-1',
    requestId: state.loadRequestId,
    document: documentFixture({ id: 'doc-1', content: 'base' }),
  });
  state = startEditingState(state, 1);
  state = updateDraftState(state, 'edited');
  state = beginDraftSave(state, { draftId: 1, content: 'edited', operationId: 'op-1' });
  state = finishDraftSaveFailure(state, {
    draftId: 1,
    error: toSessionError(Object.assign(new Error('offline'), { code: 'REQUEST_FAILED' })),
    showError: true,
  });
  assert.ok(state.draft.status === 'open' && state.draft.save.error !== null);
  const afterEdit = updateDraftState(state, 'edited again');
  assert.deepEqual(sessionStateViolations(afterEdit), []);
  assert.equal(afterEdit.draft.status === 'open' ? afterEdit.draft.save.error : 'missing', null);
  assert.equal(afterEdit.draft.status === 'open' ? afterEdit.draft.save.status : '', 'unsaved');

  const reverted = updateDraftState(state, 'base');
  assert.deepEqual(sessionStateViolations(reverted), []);
  assert.equal(reverted.draft.status === 'open' ? reverted.draft.save.status : '', 'idle');
  assert.equal(reverted.draft.status === 'open' ? reverted.draft.save.error : 'missing', null);

  const cleared = clearDraftSaveError(state);
  assert.deepEqual(sessionStateViolations(cleared), []);
  const afterClearEdit = updateDraftState(cleared, 'another edit');
  assert.deepEqual(sessionStateViolations(afterClearEdit), []);
});

test('a clean draft adopting a newer remote document drops a stale save error', () => {
  let state = createDocumentSessionState();
  state = openDocumentState(state, 'doc-1');
  state = acceptDocumentSnapshot(state, {
    docId: 'doc-1',
    requestId: state.loadRequestId,
    document: documentFixture({ id: 'doc-1', version: 0, content: 'base' }),
  });
  state = startEditingState(state, 1);
  state = beginDraftSave(state, { draftId: 1, content: 'base', operationId: 'op-1' });
  state = finishDraftSaveFailure(state, {
    draftId: 1,
    error: toSessionError(Object.assign(new Error('offline'), { code: 'REQUEST_FAILED' })),
    showError: true,
  });
  const requestId = state.loadRequestId;
  state = acceptDocumentSnapshot(state, {
    docId: 'doc-1',
    requestId,
    document: documentFixture({ id: 'doc-1', version: 1, revision: 2, content: 'remote' }),
  });
  assert.deepEqual(sessionStateViolations(state), []);
  assert.equal(state.draft.status === 'open' ? state.draft.content : '', 'remote');
  assert.equal(state.draft.status === 'open' ? state.draft.save.error : 'missing', null);
});

test('switchToReview after A to B to A cannot close the new A draft when the old save settles', async () => {
  const server = new FakeReviewServer();
  server.on('readDocument', (args) =>
    read(documentFixture({ id: args.docId, content: `doc ${args.docId}` })),
  );
  const updates: Array<Deferred<{ id: string; version: number; content: string }>> = [];
  server.on('updateDocument', (_input) => {
    const next = deferred<{ id: string; version: number; content: string }>();
    updates.push(next);
    return next.promise;
  });
  const controller = makeController(server);
  await controller.openDocument('doc-a');
  controller.startEditing();
  controller.updateDraft('old draft');
  const switching = controller.switchToReview();
  await microtasks();
  assert.equal(updates.length, 1);

  await controller.openDocument('doc-b');
  await controller.openDocument('doc-a');
  assert.equal(controller.startEditing(), true);
  controller.updateDraft('new draft');

  updates[0]!.resolve({ id: 'doc-a', version: 1, content: 'old draft' });
  assert.equal(await switching, false);
  await microtasks();
  const draft = controller.getSnapshot().draft;
  assert.equal(draft.status, 'open');
  assert.equal(draft.status === 'open' ? draft.id : 0, 2);
  assert.equal(draft.status === 'open' ? draft.content : '', 'new draft');
  controller.dispose();
});

test('discardEditDraftAndReload cannot reset a replacement draft or pollute a new session error', async () => {
  const server = new FakeReviewServer();
  let currentId = 'doc-a';
  server.on('readDocument', () =>
    read(documentFixture({ id: currentId, content: `doc ${currentId}` })),
  );
  const controller = makeController(server);
  await controller.openDocument('doc-a');
  controller.startEditing();
  controller.updateDraft('draft a');

  const reads: Array<Deferred<ReviewDocument | null>> = [];
  server.on('readDocument', () => {
    const next = deferred<ReviewDocument | null>();
    reads.push(next);
    return next.promise;
  });
  const discarding = controller.discardEditDraftAndReload();
  await microtasks();
  currentId = 'doc-b';
  const openB = controller.openDocument('doc-b');
  currentId = 'doc-a';
  const openA = controller.openDocument('doc-a');
  await microtasks();
  reads[1]!.resolve(read(documentFixture({ id: 'doc-b', content: 'doc doc-b' })));
  reads[2]!.resolve(read(documentFixture({ id: 'doc-a', content: 'doc doc-a' })));
  await Promise.all([openB, openA]);
  assert.equal(controller.startEditing(), true);
  controller.updateDraft('replacement draft');
  // Complete the discarded reload after the replacement draft exists.
  reads[0]!.resolve(read(documentFixture({ id: 'doc-a', content: 'stale old reload' })));
  assert.equal(await discarding, false);
  await microtasks();
  const draft = controller.getSnapshot().draft;
  assert.equal(draft.status, 'open');
  assert.equal(draft.status === 'open' ? draft.content : '', 'replacement draft');
  assert.equal(selectError(controller.getSnapshot()), null);
  controller.dispose();
});

test('a successful comment creation survives a following reload failure and sync recovers once', async () => {
  const server = new FakeReviewServer();
  const base = documentFixture({ id: 'doc-1', version: 0, content: 'hello world' });
  let readCount = 0;
  let created: {
    id: string;
    docId: string;
    quote: string;
    body: string;
    anchor: { from: number; to: number; version: number };
    status: 'pending';
  } | null = null;
  server.on('readDocument', () => {
    readCount += 1;
    if (readCount === 1) return read(base);
    if (readCount === 2)
      throw Object.assign(new Error('refresh failed'), { code: 'REQUEST_FAILED' });
    return read({
      ...base,
      comments: created ? [commentFixture({ id: created.id, body: created.body })] : [],
    });
  });
  server.on('createComment', (input) => {
    created = {
      id: 'comment-1',
      docId: input.docId,
      quote: input.quote,
      body: input.body,
      anchor: input.anchor,
      status: 'pending',
    };
    return Promise.resolve(created);
  });
  const controller = makeController(server);
  await controller.openDocument('doc-1');
  const result = await controller.addComment({
    quote: 'hello',
    body: 'check',
    anchor: { from: 0, to: 5, version: 0 },
  });
  assert.ok(result, 'a committed comment mutation must not be reported as failed');
  assert.equal(result.id, 'comment-1');
  assert.equal(selectError(controller.getSnapshot()), null);
  assert.equal((controller.getSnapshot() as ExtendedSnapshot).syncError?.code, 'REQUEST_FAILED');
  assert.equal(selectComments(controller.getSnapshot()).length, 0);
  assert.equal(server.callsOf('createComment').length, 1);

  await controller.reload();
  await microtasks();
  assert.equal(selectComments(controller.getSnapshot()).length, 1);
  assert.equal(
    (controller.getSnapshot() as ExtendedSnapshot).syncError,
    null,
    'a successful resync clears the sync error',
  );
  assert.equal(server.callsOf('createComment').length, 1, 'recovery must not resubmit');
  controller.dispose();
});

test('successful delete and decision mutations are not failed by their follow-up reload', async () => {
  const server = new FakeReviewServer();
  const document = documentFixture({
    id: 'doc-1',
    version: 0,
    revision: 1,
    content: 'hello world',
    suggestions: [
      {
        id: 'suggestion-1',
        status: 'pending',
        baseVersion: 0,
        from: 0,
        to: 5,
        expected: 'hello',
        replacement: 'HELLO',
        order: 0,
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    ],
    comments: [commentFixture({ id: 'comment-1' })],
  });
  let reads = 0;
  server.on('readDocument', () => {
    reads += 1;
    if (reads === 1) return read(document);
    throw Object.assign(new Error('refresh failed'), { code: 'REQUEST_FAILED' });
  });
  server.on('deleteComment', () => ({ docId: 'doc-1', deleted: true as const }));
  server.on('decide', (input) => ({
    id: input.suggestionId,
    status: 'accepted' as const,
    version: 1,
  }));
  const controller = makeController(server);
  await controller.openDocument('doc-1');

  const deleted = await controller.deleteComment('comment-1');
  assert.equal(deleted, true, 'a committed delete must not be reported as failed');
  assert.equal((controller.getSnapshot() as ExtendedSnapshot).syncError?.code, 'REQUEST_FAILED');

  server.on('decide', (input) => ({
    id: input.suggestionId,
    status: 'accepted' as const,
    version: 1,
  }));
  const decision = await controller.decide('suggestion-1', 'accept');
  assert.ok(decision, 'a committed decision without a snapshot must survive a failed refresh');
  assert.equal(server.callsOf('decide').length, 1);
  assert.equal(server.callsOf('deleteComment').length, 1);
  controller.dispose();
});

test('INVALID_RESPONSE is an uncertain response and retries keep the same operation id', async () => {
  const server = new FakeReviewServer();
  server.on('readDocument', () =>
    read(documentFixture({ id: 'doc-1', version: 0, revision: 1, content: 'hello' })),
  );
  const ids: string[] = [];
  let attempt = 0;
  server.on('decide', (input) => {
    ids.push(input.operationId);
    attempt += 1;
    if (attempt === 1)
      throw Object.assign(new Error('invalid response'), { code: 'INVALID_RESPONSE' });
    return {
      id: input.suggestionId,
      status: 'accepted' as const,
      version: 1,
      document: documentFixture({ id: 'doc-1', version: 1, revision: 2, content: 'HELLO' }),
    };
  });
  const controller = makeController(server);
  await controller.openDocument('doc-1');
  assert.equal(await controller.decide('suggestion-1', 'accept'), null);
  await controller.decide('suggestion-1', 'accept');
  assert.equal(ids.length, 2);
  assert.equal(ids[1], ids[0], 'an unparseable response does not prove the server rolled back');
  controller.dispose();
});

test('an old session failure cannot delete the newer session intent identity', async () => {
  const server = new FakeReviewServer();
  server.on('readDocument', (args) =>
    read(
      documentFixture({ id: args.docId, version: 0, revision: 1, content: `doc ${args.docId}` }),
    ),
  );
  const first = deferred<never>();
  const second = deferred<never>();
  const ids: string[] = [];
  server.on('decide', (input) => {
    ids.push(input.operationId);
    return ids.length === 1
      ? first.promise
      : ids.length === 2
        ? second.promise
        : Promise.resolve({ id: input.suggestionId, status: 'accepted' as const, version: 1 });
  });
  const controller = makeController(server);
  await controller.openDocument('doc-a');
  const oldDecision = controller.decide('suggestion-1', 'accept');
  await microtasks();
  await controller.openDocument('doc-b');
  const newDecision = controller.decide('suggestion-1', 'accept');
  await microtasks();
  assert.equal(ids.length, 2);
  first.reject(Object.assign(new Error('old conflict'), { code: 'VERSION_CONFLICT' }));
  second.reject(Object.assign(new Error('new timeout'), { code: 'REQUEST_FAILED' }));
  await Promise.all([oldDecision, newDecision]);
  await controller.decide('suggestion-1', 'accept');
  assert.equal(ids.length, 3);
  assert.equal(ids[2], ids[1], 'old session rejection must not clear the new intent identity');
  controller.dispose();
});

test('uncertain operation ids survive document switch and return', async () => {
  const server = new FakeReviewServer();
  server.on('readDocument', (args) =>
    read(
      documentFixture({ id: args.docId, version: 0, revision: 1, content: `doc ${args.docId}` }),
    ),
  );
  const ids: string[] = [];
  let attempt = 0;
  server.on('decide', (input) => {
    ids.push(input.operationId);
    attempt += 1;
    if (attempt === 1) throw Object.assign(new Error('timeout'), { code: 'REQUEST_FAILED' });
    return {
      id: input.suggestionId,
      status: 'accepted' as const,
      version: 1,
      document: documentFixture({ id: 'doc-a', version: 1, revision: 2, content: 'accepted' }),
    };
  });
  const controller = makeController(server);
  await controller.openDocument('doc-a');
  await controller.decide('suggestion-1', 'accept');
  await controller.openDocument('doc-b');
  await controller.openDocument('doc-a');
  await controller.decide('suggestion-1', 'accept');
  assert.equal(ids.length, 2);
  assert.equal(ids[1], ids[0], 'reopening the same document must preserve the uncertain intent id');
  controller.dispose();
});

test('saved content advances the loaded snapshot and rejects a stale version response', async () => {
  const server = new FakeReviewServer();
  const base = documentFixture({ id: 'doc-1', version: 0, revision: 1, content: 'base' });
  const stale = documentFixture({ id: 'doc-1', version: 0, revision: 2, content: 'stale' });
  let reads = 0;
  server.on('readDocument', () => {
    reads += 1;
    return read(reads === 1 ? base : stale);
  });
  server.on('updateDocument', (input) => ({
    id: 'doc-1',
    version: 1,
    content: input.content,
  }));
  const controller = makeController(server);
  await controller.openDocument('doc-1');
  controller.startEditing();
  controller.updateDraft('saved');
  assert.equal(await controller.saveDraft(), true);
  await microtasks();
  const snapshot = controller.getSnapshot();
  assert.equal(selectDocument(snapshot)?.content, 'saved');
  assert.equal(selectDocument(snapshot)?.version, 1);
  assert.equal(snapshot.draft.status === 'open' ? snapshot.draft.baseVersion : -1, 1);
  assert.equal(snapshot.draft.status === 'open' ? snapshot.draft.content : '', 'saved');
  assert.equal(selectDocument(snapshot)?.revision, 1, 'the stale response was rejected');
  controller.dispose();
});

test('a newer remote version known before the save response keeps its conflict and watermark', () => {
  let state = createDocumentSessionState();
  state = openDocumentState(state, 'doc-1');
  state = acceptDocumentSnapshot(state, {
    docId: 'doc-1',
    requestId: state.loadRequestId,
    document: documentFixture({ id: 'doc-1', version: 0, revision: 1, content: 'base' }),
  });
  state = startEditingState(state, 1);
  state = updateDraftState(state, 'local save');
  state = beginDraftSave(state, { draftId: 1, content: 'local save', operationId: 'op-1' });
  const requestId = state.loadRequestId;
  state = acceptDocumentSnapshot(state, {
    docId: 'doc-1',
    requestId,
    document: documentFixture({ id: 'doc-1', version: 2, revision: 3, content: 'remote' }),
  });
  assert.equal(state.draft.status === 'open' ? state.draft.remote?.version : null, 2);
  state = finishDraftSaveSuccess(state, { draftId: 1, content: 'local save', version: 1 });
  const snapshot = state;
  assert.deepEqual(sessionStateViolations(snapshot), []);
  assert.equal(snapshot.draft.status === 'open' ? snapshot.draft.remote?.version : null, 2);
  assert.equal(selectDocument(snapshot)?.content, 'remote');
  assert.equal(selectDocument(snapshot)?.version, 2);
  assert.equal(snapshot.draft.status === 'open' ? snapshot.draft.baseVersion : -1, 1);
  assert.equal(snapshot.draft.status === 'open' ? snapshot.draft.content : '', 'local save');
  assert.ok(snapshot.versionWatermark >= 2);
});

test('saving continued edits preserves a newer remote conflict and leaves the draft dirty', () => {
  let state = createDocumentSessionState();
  state = openDocumentState(state, 'doc-1');
  state = acceptDocumentSnapshot(state, {
    docId: 'doc-1',
    requestId: state.loadRequestId,
    document: documentFixture({ id: 'doc-1', version: 0, revision: 1, content: 'base' }),
  });
  state = startEditingState(state, 1);
  state = updateDraftState(state, 'saved part');
  state = beginDraftSave(state, { draftId: 1, content: 'saved part', operationId: 'op-1' });
  state = updateDraftState(state, 'still editing');
  const requestId = state.loadRequestId;
  state = acceptDocumentSnapshot(state, {
    docId: 'doc-1',
    requestId,
    document: documentFixture({ id: 'doc-1', version: 2, revision: 3, content: 'remote' }),
  });
  state = finishDraftSaveSuccess(state, {
    draftId: 1,
    content: 'saved part',
    version: 1,
  });
  assert.deepEqual(sessionStateViolations(state), []);
  assert.equal(selectDocument(state)?.content, 'remote');
  assert.equal(selectDocument(state)?.version, 2);
  assert.equal(state.draft.status === 'open' ? state.draft.content : '', 'still editing');
  assert.equal(state.draft.status === 'open' ? state.draft.save.status : '', 'unsaved');
  assert.equal(state.draft.status === 'open' ? state.draft.remote?.version : null, 2);
  assert.equal(state.draft.status === 'open' ? state.draft.baseVersion : -1, 1);
});

test('a save failure keeps a dirty draft valid across a remote update and a retry', () => {
  let state = createDocumentSessionState();
  state = openDocumentState(state, 'doc-1');
  state = acceptDocumentSnapshot(state, {
    docId: 'doc-1',
    requestId: state.loadRequestId,
    document: documentFixture({ id: 'doc-1', version: 0, revision: 1, content: 'base' }),
  });
  state = startEditingState(state, 1);
  state = updateDraftState(state, 'local');
  state = beginDraftSave(state, { draftId: 1, content: 'local', operationId: 'op-1' });
  state = finishDraftSaveFailure(state, {
    draftId: 1,
    error: toSessionError(Object.assign(new Error('offline'), { code: 'REQUEST_FAILED' })),
    showError: true,
  });
  const requestId = state.loadRequestId;
  state = acceptDocumentSnapshot(state, {
    docId: 'doc-1',
    requestId,
    document: documentFixture({ id: 'doc-1', version: 1, revision: 2, content: 'remote' }),
  });
  assert.deepEqual(sessionStateViolations(state), []);
  assert.equal(state.draft.status === 'open' ? state.draft.content : '', 'local');
  assert.equal(
    state.draft.status === 'open' ? state.draft.save.error?.code : null,
    'REQUEST_FAILED',
  );
  assert.equal(state.draft.status === 'open' ? state.draft.remote?.version : null, 1);
  state = beginDraftSave(state, { draftId: 1, content: 'local', operationId: 'op-1' });
  assert.equal(state.draft.status === 'open' ? state.draft.save.error : null, null);
  state = finishDraftSaveSuccess(state, {
    draftId: 1,
    content: 'local',
    version: 2,
  });
  assert.deepEqual(sessionStateViolations(state), []);
  assert.equal(selectDocument(state)?.content, 'local');
  assert.equal(state.draft.status === 'open' ? state.draft.save.status : '', 'saved');
});

test('switchToReview returns true after a committed save even when refresh fails', async () => {
  const server = new FakeReviewServer();
  let reads = 0;
  server.on('readDocument', () => {
    reads += 1;
    if (reads === 1)
      return read(documentFixture({ id: 'doc-1', version: 0, revision: 1, content: 'base' }));
    throw Object.assign(new Error('refresh failed'), { code: 'REQUEST_FAILED' });
  });
  server.on('updateDocument', (input) => ({ id: 'doc-1', version: 1, content: input.content }));
  const controller = makeController(server);
  await controller.openDocument('doc-1');
  controller.startEditing();
  controller.updateDraft('saved');
  assert.equal(await controller.switchToReview(), true);
  await microtasks();
  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.draft.status, 'closed');
  assert.equal(selectDocument(snapshot)?.content, 'saved');
  assert.equal(snapshot.syncError?.code, 'REQUEST_FAILED');
  assert.equal(selectError(snapshot), null);
  controller.dispose();
});

test('switching to review immediately after save shows saved content despite a stale reload', async () => {
  const server = new FakeReviewServer();
  const base = documentFixture({ id: 'doc-1', version: 0, revision: 1, content: 'base' });
  const stale = documentFixture({ id: 'doc-1', version: 0, revision: 2, content: 'old' });
  let reads = 0;
  server.on('readDocument', () => {
    reads += 1;
    return read(reads === 1 ? base : stale);
  });
  server.on('updateDocument', (input) => ({ id: 'doc-1', version: 1, content: input.content }));
  const controller = makeController(server);
  await controller.openDocument('doc-1');
  controller.startEditing();
  controller.updateDraft('saved');
  assert.equal(await controller.switchToReview(), true);
  await microtasks();
  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.draft.status, 'closed');
  assert.equal(selectDocument(snapshot)?.content, 'saved');
  assert.equal(selectDocument(snapshot)?.version, 1);
  assert.equal(selectDocument(snapshot)?.revision, 1);
  controller.dispose();
});

test('a stale discard reload failure cannot update the replacement session error', async () => {
  const server = new FakeReviewServer();
  server.on('readDocument', (args) =>
    read(documentFixture({ id: args.docId, content: `doc ${args.docId}` })),
  );
  const controller = makeController(server);
  await controller.openDocument('doc-a');
  controller.startEditing();
  controller.updateDraft('draft a');
  const reads: Array<Deferred<ReviewDocument | null>> = [];
  let queued = false;
  server.on('readDocument', (args) => {
    if (!queued) {
      queued = true;
      const next = deferred<ReviewDocument | null>();
      reads.push(next);
      return next.promise;
    }
    return read(documentFixture({ id: args.docId, content: `doc ${args.docId}` }));
  });
  const discarding = controller.discardEditDraftAndReload();
  await microtasks();
  assert.equal(reads.length, 1);
  reads[0]!.reject(Object.assign(new Error('refresh failed'), { code: 'REQUEST_FAILED' }));
  // Schedule the document switch between the reload rejection and discard's
  // catch continuation.
  queueMicrotask(() => {
    void controller.openDocument('doc-b');
  });
  assert.equal(await discarding, false);
  await microtasks();
  assert.equal(controller.getSnapshot().docId, 'doc-b');
  assert.equal(selectError(controller.getSnapshot()), null);
  assert.equal(controller.getSnapshot().syncError, null);
  controller.dispose();
});

test('a draft owner and an operation owner with the same number cannot clear each other intent', async () => {
  const server = new FakeReviewServer();
  const docA = documentFixture({ id: 'doc-a', version: 0, revision: 1, content: 'A' });
  const docB = documentFixture({ id: 'doc-b', version: 0, revision: 1, content: 'B' });
  server.on('readDocument', (args) => read(args.docId === 'doc-a' ? docA : docB));
  const saveIds: string[] = [];
  const saveAttempts: Array<Deferred<{ id: string; version: number; content: string }>> = [];
  server.on('updateDocument', (input) => {
    saveIds.push(input.operationId);
    const next = deferred<{ id: string; version: number; content: string }>();
    saveAttempts.push(next);
    return next.promise;
  });
  const decideIds: string[] = [];
  server.on('decide', (input) => {
    decideIds.push(input.operationId);
    throw Object.assign(new Error('version conflict'), { code: 'VERSION_CONFLICT' });
  });
  const controller = makeController(server);
  await controller.openDocument('doc-a');
  // First draft gets id 1; its save intent stays uncertain after the failure.
  assert.equal(controller.startEditing(), true);
  controller.updateDraft('same draft content');
  const firstSave = controller.saveDraft();
  await microtasks();
  assert.equal(saveAttempts.length, 1);
  saveAttempts[0]!.reject(Object.assign(new Error('timeout'), { code: 'REQUEST_FAILED' }));
  await assert.rejects(firstSave, /timeout/);
  assert.equal(saveIds[0], 'op-1');

  // The first ordinary operation gets operation token 1, colliding with draft 1.
  await controller.openDocument('doc-b');
  await controller.decide('suggestion-1', 'accept');
  assert.equal(decideIds.length, 1);
  assert.equal(controller.getSnapshot().lastError?.code, 'VERSION_CONFLICT');

  // Reopen A with a replacement draft (id 2) and retry the same save intent.
  await controller.openDocument('doc-a');
  assert.equal(controller.startEditing(), true);
  controller.updateDraft('same draft content');
  const retry = controller.saveDraft();
  await microtasks();
  assert.equal(saveAttempts.length, 2);
  assert.equal(
    saveIds[1],
    saveIds[0],
    'a definite business failure must not clear an unrelated draft save intent',
  );
  saveAttempts[1]!.resolve({ id: 'doc-a', version: 1, content: 'same draft content' });
  assert.equal(await retry, true);
  controller.dispose();
});

test('return to review waits for composition and captures edits made while saving', async () => {
  const server = new FakeReviewServer();
  let content = 'initial';
  let version = 0;
  let editor: string | null = null;
  const writes: string[] = [];
  server.on('readDocument', () => read(documentFixture({ id: 'doc-1', content, version })));
  server.on('updateDocument', (input) => {
    writes.push(input.content);
    content = input.content;
    editor = 'second';
    return { id: 'doc-1', version: ++version, content };
  });
  const controller = makeController(server);
  await controller.openDocument('doc-1');
  assert.equal(controller.startEditing(), true);
  assert.equal(await controller.switchToReview(() => editor), false);
  assert.deepEqual(writes, []);
  editor = 'first';
  assert.equal(await controller.switchToReview(() => editor), true);
  assert.deepEqual(writes, ['first', 'second']);
  controller.dispose();
});

test('cancelled composition can leave without overwriting a newer remote version', async () => {
  const server = new FakeReviewServer();
  let version = 0;
  server.on('readDocument', () =>
    read(
      documentFixture({
        id: 'doc-1',
        version,
        revision: version + 1,
        content: version ? 'remote' : 'initial',
      }),
    ),
  );
  const controller = makeController(server);
  await controller.openDocument('doc-1');
  controller.startEditing();
  controller.inputPending();
  version = 1;
  await controller.reload('doc-1');
  const draft = controller.getSnapshot().draft;
  assert.equal(draft.status === 'open' && draft.remote?.version, 1);
  assert.equal(await controller.switchToReview(() => null), false);
  assert.equal(await controller.switchToReview(() => 'initial'), true);
  assert.equal(selectDocument(controller.getSnapshot())?.content, 'remote');
  controller.dispose();
});
