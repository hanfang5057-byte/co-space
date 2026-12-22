import test from 'node:test';
import assert from 'node:assert/strict';
import {
  cloneDocument,
  commentFixture,
  documentFixture,
  suggestionFixture,
} from './support/review-session-fixture.ts';
import {
  acceptDocumentSnapshot,
  acceptMutationSnapshot,
  assertSessionInvariants,
  beginDraftSave,
  beginOperationState,
  createDocumentSessionState,
  dismissSessionErrorState,
  finishDraftSaveFailure,
  finishDraftSaveSuccess,
  freezeSessionSnapshot,
  openDocumentState,
  selectCanEdit,
  selectComments,
  selectEditBlockers,
  selectEditDirty,
  selectEditSaveState,
  selectRemoteContent,
  selectRemoteKept,
  selectRemoteVersion,
  selectSuggestions,
  sessionStateViolations,
  setSessionErrorState,
  settleSavedState,
  startEditingState,
  toSessionError,
  updateDraftState,
  keepDraftOverRemote,
  type DocumentSessionSnapshot,
} from '../packages/review-ui/src/document-session-state.ts';

function readyState(document = documentFixture({ id: 'doc-1' })): DocumentSessionSnapshot {
  let state = openDocumentState(createDocumentSessionState(), document.id);
  const requestId = state.loadRequestId;
  state = acceptDocumentSnapshot(state, {
    docId: document.id,
    requestId,
    document: cloneDocument(document),
  });
  assertSessionInvariants(state);
  return freezeSessionSnapshot(state);
}

test('a new snapshot is idle and immutable', () => {
  const state = createDocumentSessionState();
  assert.equal(state.docId, null);
  assert.equal(state.load.status, 'idle');
  assert.equal(selectCanEdit(state), false);
  assert.ok(Object.isFrozen(state));
  assert.ok(Object.isFrozen(state.operations.active));
  assert.throws(() => {
    (state as { docId: string | null }).docId = 'tampered';
  }, TypeError);
  assert.throws(
    () => assertSessionInvariants({ ...state, draft: { status: 'open' } as never }),
    Error,
  );
});

test('document open and load transitions require the request that still owns the session', () => {
  const initial = createDocumentSessionState();
  const opened = openDocumentState(initial, 'doc-1');
  assert.equal(opened.load.status, 'loading');
  const requestId = opened.loadRequestId;
  const loaded = acceptDocumentSnapshot(opened, {
    docId: 'doc-1',
    requestId,
    document: documentFixture({ id: 'doc-1' }),
  });
  assert.equal(loaded.load.status, 'ready');
  assert.equal(selectComments(loaded).length, 0);
  assertSessionInvariants(loaded);
  // A duplicate or late response with the old request id is ignored.
  const stale = acceptDocumentSnapshot(loaded, {
    docId: 'doc-1',
    requestId: requestId - 1,
    document: documentFixture({ id: 'doc-1', content: 'stale' }),
  });
  assert.equal(stale, loaded);
  // Opening the same loaded document is idempotent.
  assert.equal(openDocumentState(loaded, 'doc-1'), loaded);
  // Switching invalidates the previous token and closes the draft.
  const switched = openDocumentState(loaded, 'doc-2');
  assert.equal(switched.load.status, 'loading');
  assert.notEqual(switched.sessionGeneration, loaded.sessionGeneration);
  assert.notEqual(switched.loadRequestId, loaded.loadRequestId);
});

test('a stale revision cannot roll an authoritative snapshot backwards', () => {
  const loaded = readyState(documentFixture({ id: 'doc-1', revision: 5, content: 'latest' }));
  const requestId = loaded.loadRequestId;
  const older = acceptDocumentSnapshot(loaded, {
    docId: 'doc-1',
    requestId,
    document: documentFixture({ id: 'doc-1', revision: 4, content: 'older' }),
  });
  assert.equal(older, loaded);
  const mutationOlder = acceptMutationSnapshot(
    loaded,
    documentFixture({ id: 'doc-1', revision: 4, content: 'older mutation' }),
  );
  assert.equal(mutationOlder, loaded);
  const newer = acceptMutationSnapshot(
    loaded,
    documentFixture({ id: 'doc-1', revision: 6, content: 'newer' }),
  );
  assert.equal(newer.load.status, 'ready');
  assert.equal(newer.load.status === 'ready' ? newer.load.document.content : '', 'newer');
});

test('selectors derive editability, ordering and busy state without duplicating state', () => {
  const withObjects = documentFixture({
    id: 'doc-1',
    suggestions: [
      suggestionFixture({ id: 's2', from: 8, to: 10 }),
      suggestionFixture({ id: 's1', from: 1, to: 2 }),
    ],
    comments: [commentFixture({ id: 'c1' })],
  });
  const state = readyState(withObjects);
  assert.equal(selectCanEdit(state), false);
  assert.deepEqual(
    selectSuggestions(state).map((item) => item.id),
    ['s1', 's2'],
  );
  assert.equal(selectComments(state).length, 1);
  const before = selectSuggestions(state);
  before.reverse();
  assert.deepEqual(
    selectSuggestions(state).map((item) => item.id),
    ['s1', 's2'],
    'derived arrays must not share mutable state',
  );
  assert.equal(selectEditDirty(state), false);
  assert.equal(selectEditSaveState(state), 'idle');
});

test('editing drafts protect local content from remote reloads and save failures', () => {
  let state = readyState(documentFixture({ id: 'doc-1', version: 2, content: 'base' }));
  state = startEditingState(state, 1);
  assert.equal(state.draft.status, 'open');
  state = updateDraftState(state, 'local draft');
  assert.equal(selectEditDirty(state), true);
  assert.equal(selectEditSaveState(state), 'unsaved');
  // A remote reload keeps the dirty content and reports the protected version.
  const requestId = state.loadRequestId;
  state = acceptDocumentSnapshot(state, {
    docId: 'doc-1',
    requestId,
    document: documentFixture({ id: 'doc-1', version: 3, revision: 2, content: 'remote' }),
  });
  assert.equal(state.draft.status === 'open' ? state.draft.content : '', 'local draft');
  assert.equal(state.draft.status === 'open' ? state.draft.remote?.version : null, 3);
  // Saving begins with one retry identity and a failure keeps the draft intact.
  state = beginDraftSave(state, { draftId: 1, content: 'local draft', operationId: 'op-1' });
  assert.equal(state.draft.status === 'open' ? state.draft.save.operationId : null, 'op-1');
  state = finishDraftSaveFailure(state, {
    draftId: 1,
    error: toSessionError(Object.assign(new Error('offline'), { code: 'REQUEST_FAILED' })),
    showError: true,
  });
  assert.equal(state.draft.status === 'open' ? state.draft.content : '', 'local draft');
  assert.equal(state.draft.status === 'open' ? state.draft.save.status : '', 'error');
  assert.equal(state.draft.status === 'open' ? state.draft.save.operationId : null, 'op-1');
  assert.ok(state.draft.status === 'open' ? state.draft.save.error : null);
  // A new edit clears the retry identity because it is a different content intent.
  state = updateDraftState(state, 'local draft two');
  assert.equal(state.draft.status === 'open' ? state.draft.save.operationId : null, null);
  // Success updates the base without clearing edits made while saving.
  state = beginDraftSave(state, { draftId: 1, content: 'local draft two', operationId: 'op-2' });
  state = finishDraftSaveSuccess(state, { draftId: 1, content: 'local draft two', version: 4 });
  assert.equal(state.draft.status === 'open' ? state.draft.baseVersion : 0, 4);
  assert.equal(state.draft.status === 'open' ? state.draft.content : '', 'local draft two');
  assert.equal(selectEditDirty(state), false);
  assert.equal(selectEditSaveState(state), 'saved');
  state = settleSavedState(state);
  assert.equal(selectEditSaveState(state), 'idle');
  // Keep-draft dismisses the remote version without losing local content.
  state = updateDraftState(state, 'another local edit');
  const requestId2 = state.loadRequestId;
  state = acceptDocumentSnapshot(state, {
    docId: 'doc-1',
    requestId: requestId2,
    document: documentFixture({ id: 'doc-1', version: 5, revision: 3, content: 'remote 2' }),
  });
  state = keepDraftOverRemote(state);
  assert.equal(state.draft.status === 'open' ? state.draft.content : '', 'another local edit');
  // Keeping the draft records the decision but keeps the remote snapshot so
  // the user can compare it again or reload it explicitly later.
  assert.equal(selectRemoteVersion(state), 5);
  assert.equal(selectRemoteContent(state), 'remote 2');
  assert.equal(selectRemoteKept(state), true);
  assert.equal(state.draft.status === 'open' ? state.draft.dismissedRemoteVersion : null, 5);
  assertSessionInvariants(state);
});

test('a clean draft adopts a remote reload while a saving echo is not a conflict', () => {
  let state = readyState(documentFixture({ id: 'doc-1', version: 1, content: 'base' }));
  state = startEditingState(state, 1);
  const requestId = state.loadRequestId;
  state = acceptDocumentSnapshot(state, {
    docId: 'doc-1',
    requestId,
    document: documentFixture({ id: 'doc-1', version: 2, revision: 2, content: 'new base' }),
  });
  assert.equal(state.draft.status === 'open' ? state.draft.content : '', 'new base');
  assert.equal(state.draft.status === 'open' ? state.draft.baseVersion : 0, 2);
  // Saving content that arrives back through the feed before the save response
  // must not produce a remote-conflict banner.
  state = updateDraftState(state, 'saving content');
  state = beginDraftSave(state, { draftId: 1, content: 'saving content', operationId: 'op-1' });
  const requestId2 = state.loadRequestId;
  state = acceptDocumentSnapshot(state, {
    docId: 'doc-1',
    requestId: requestId2,
    document: documentFixture({ id: 'doc-1', version: 3, revision: 3, content: 'saving content' }),
  });
  assert.equal(state.draft.status === 'open' ? state.draft.remote : null, null);
  assert.equal(state.draft.status === 'open' ? state.draft.content : '', 'saving content');
});

test('edit blockers name only the concrete unfinished review items that remain', () => {
  const withObjects = readyState(
    documentFixture({
      id: 'doc-1',
      suggestions: [
        suggestionFixture({ id: 's1', status: 'pending' }),
        suggestionFixture({ id: 's2', status: 'conflicted' }),
        suggestionFixture({ id: 's3', status: 'accepted' }),
        suggestionFixture({ id: 's4', status: 'rejected' }),
      ],
      comments: [
        commentFixture({ id: 'c1', status: 'pending' }),
        commentFixture({ id: 'c2', status: 'sent' }),
        commentFixture({ id: 'c3', status: 'processed' }),
      ],
    }),
  );
  assert.deepEqual(
    selectEditBlockers(withObjects).map((blocker) => [blocker.kind, blocker.count]),
    [
      ['pending-suggestions', 1],
      ['conflicted-suggestions', 1],
      ['pending-comments', 1],
    ],
  );
  assert.equal(selectCanEdit(withObjects), false);
  const remaining = readyState(
    documentFixture({
      id: 'doc-1',
      suggestions: [suggestionFixture({ id: 's2', status: 'conflicted' })],
      comments: [commentFixture({ id: 'c2', status: 'sent' })],
    }),
  );
  assert.deepEqual(
    selectEditBlockers(remaining).map((blocker) => [blocker.kind, blocker.count]),
    [['conflicted-suggestions', 1]],
  );
  const clear = readyState(
    documentFixture({
      id: 'doc-1',
      suggestions: [suggestionFixture({ id: 's4', status: 'rejected' })],
      comments: [commentFixture({ id: 'c3', status: 'processed' })],
    }),
  );
  assert.deepEqual(selectEditBlockers(clear), []);
  assert.equal(selectCanEdit(clear), true);
});

test('illegal state combinations are rejected rather than constructed', () => {
  const valid = readyState(documentFixture({ id: 'doc-1' }));
  assert.deepEqual(sessionStateViolations(valid), []);
  const cases: Array<[string, unknown]> = [
    [
      'draft without loaded document',
      {
        ...openDocumentState(valid, 'doc-2'),
        draft: {
          status: 'open',
          id: 1,
          docId: 'doc-2',
          baseVersion: 0,
          baseContent: '',
          content: '',
          revision: 0,
          save: { status: 'idle', operationId: null, submittedContent: null, error: null },
          remote: null,
          remoteFailure: null,
          dismissedRemoteVersion: null,
        },
      },
    ],
    [
      'loaded document of another id',
      {
        ...valid,
        load: { status: 'ready', docId: 'doc-1', document: documentFixture({ id: 'other' }) },
      },
    ],
    [
      'saving without operation id',
      {
        ...startEditingState(valid, 1),
        draft: {
          ...(startEditingState(valid, 1).draft as Record<string, unknown>),
          save: { status: 'saving', operationId: null, submittedContent: 'x', error: null },
        },
      },
    ],
    [
      'active operation in closed session',
      { ...createDocumentSessionState(), operations: { active: { send: 1 } } },
    ],
  ];
  for (const [label, candidate] of cases) {
    assert.throws(
      () => assertSessionInvariants(candidate as DocumentSessionSnapshot),
      Error,
      label,
    );
  }
  const errorState = setSessionErrorState(valid, toSessionError(new Error('x')));
  assert.ok(errorState.lastError);
  const dismissed = dismissSessionErrorState(errorState);
  assert.equal(dismissed.lastError, null);
  assert.equal(dismissed.errorDismissed, true);
  const withOperation = beginOperationState(valid, 'send', 1);
  assert.deepEqual(withOperation.operations.active, { send: 1 });
  assertSessionInvariants(withOperation);
});
