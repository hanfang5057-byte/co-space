import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createReviewApi,
  type ReviewApi,
  type ReviewApiMethod,
  type ReviewApiRequestMap,
  type ReviewApiResultMap,
} from '../packages/adapter-contract/src/index.ts';
import { createHostApi } from '../packages/host-api/src/index.ts';
import {
  createDocumentSessionController,
  type DocumentSessionController,
  type DocumentSessionEnvironment,
} from '../packages/review-ui/src/document-session-controller.ts';
import {
  selectComments,
  selectDocument,
  selectEditDirty,
  selectEditSaveError,
  selectError,
  selectRemoteFailure,
  selectRemoteVersion,
  selectSuggestions,
} from '../packages/review-ui/src/document-session-state.ts';
import { createServices } from './support/node-services.ts';

async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  for (let attempt = 0; attempt < 400; attempt += 1) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(message);
}

test('two controller surfaces stay consistent through the real kernel and change feed', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-session-integration-'));
  const services = createServices(home);
  const host = createHostApi({
    kernel: services.kernel,
    prompt: async () => ({ accepted: true }),
    resolveTarget: async () => ({ sessionId: 'session-1' }),
  });

  const makeApi = (): ReviewApi => {
    async function request<K extends ReviewApiMethod>(
      method: K,
      args: ReviewApiRequestMap[K],
      _options?: { signal?: AbortSignal },
    ): Promise<ReviewApiResultMap[K]> {
      return host.dispatch(method, args);
    }
    return createReviewApi({
      request,
      subscribeChanges: (listener, onStatus) => {
        onStatus?.('connected');
        return services.subscribeChanges((event) => {
          if (event.type === 'changed') {
            listener({
              type: 'changed',
              documentId: event.documentId,
              ...(typeof event.revision === 'number' ? { revision: event.revision } : {}),
              ...(event.deleted ? { deleted: true } : {}),
              kinds: event.kinds,
            });
          } else {
            listener({ type: 'tree.changed', treeRevision: event.treeRevision });
          }
        });
      },
    });
  };

  const environment: DocumentSessionEnvironment = {
    sessionId: 'session-1',
    canCopy: false,
    canSend: true,
    canCreate: false,
    conversation: {
      send: async (request) => {
        const result = await host.dispatch('sendComments', {
          docId: request.documentId,
          commentIds: request.commentIds,
          sessionId: request.conversationId ?? 'session-1',
          operationId: request.requestId,
        });
        return {
          requestId: result.requestId,
          status: result.status,
          ...(result.sessionId ? { conversationId: result.sessionId } : {}),
          ...(result.createdSession ? { createdConversation: true } : {}),
        };
      },
    },
  };

  const api1 = makeApi();
  const api2 = makeApi();
  let id = 0;
  const makeController = (api: ReviewApi): DocumentSessionController =>
    createDocumentSessionController({
      review: api,
      getEnvironment: () => environment,
      requestId: () => `ui-op-${++id}`,
      enableChangeSync: true,
      changeSync: { debounceMs: 0, isHidden: () => false },
      onListRefresh: async () =>
        api.request('getDocumentSummaries', {}).then((rows) =>
          rows.map((row) => ({
            id: row.id,
            ...(row.revision === undefined ? {} : { revision: row.revision }),
          })),
        ),
      autosaveDelayMs: 0,
    });

  const first = makeController(api1);
  const second = makeController(api2);
  try {
    const created = await api1.request('createDocument', {
      content: 'one two three',
      operationId: 'integration-create',
    });
    const docId = created.id;
    await first.openDocument(docId);
    await second.openDocument(docId);
    await waitFor(
      () =>
        selectDocument(first.getSnapshot())?.id === docId &&
        selectDocument(second.getSnapshot())?.id === docId,
      'both surfaces did not load the created document',
    );

    // Edit and save on the page; the other surface catches up from the feed.
    assert.equal(first.startEditing(), true);
    first.updateDraft('one two three four');
    assert.equal(await first.saveDraft(), true);
    await waitFor(
      () => selectDocument(second.getSnapshot())?.content === 'one two three four',
      'the second surface did not reload the saved content',
    );

    // Create, observe, and delete a comment across the two surfaces.
    const commentDoc = selectDocument(first.getSnapshot())!;
    const from = commentDoc.content.indexOf('two');
    const createdComment = await first.addComment({
      quote: 'two',
      body: 'check this',
      anchor: { from, to: from + 3, version: commentDoc.version },
    });
    assert.ok(createdComment);
    await waitFor(
      () => selectComments(second.getSnapshot()).some((item) => item.id === createdComment.id),
      'the second surface did not receive the created comment',
    );
    assert.equal(await second.deleteComment(createdComment.id), true);
    await waitFor(
      () => selectComments(first.getSnapshot()).length === 0,
      'the first surface did not observe the deleted comment',
    );

    // An Agent suggestion arrives through the kernel and both surfaces decide it.
    const beforeProposal = selectDocument(second.getSnapshot())!;
    const proposalFrom = beforeProposal.content.indexOf('three');
    const proposal = services.space.propose({
      docId,
      baseVersion: beforeProposal.version,
      from: proposalFrom,
      to: proposalFrom + 5,
      expected: 'three',
      replacement: 'THREE',
      operationId: 'agent-propose-integration',
    });
    const suggestionId = proposal.suggestion.id;
    await waitFor(
      () =>
        selectSuggestions(first.getSnapshot()).some((item) => item.id === suggestionId) &&
        selectSuggestions(second.getSnapshot()).some((item) => item.id === suggestionId),
      'both surfaces did not receive the Agent suggestion',
    );
    await second.decide(suggestionId, 'accept');
    await waitFor(
      () =>
        selectDocument(first.getSnapshot())?.content === 'one two THREE four' &&
        selectDocument(second.getSnapshot())?.content === 'one two THREE four',
      'accepting the suggestion did not update both surfaces',
    );

    // A concurrent remote save protects the draft and then surfaces the conflict.
    first.updateDraft('local draft');
    const conflicted = selectDocument(first.getSnapshot())!;
    await api2.request('updateDocument', {
      docId,
      baseVersion: conflicted.version,
      content: 'remote version',
      operationId: 'remote-edit-integration',
    });
    await waitFor(
      () => selectRemoteVersion(first.getSnapshot()) !== null,
      'the dirty draft did not record the incoming remote version',
    );
    const draftAfterRemote = first.getSnapshot().draft;
    assert.equal(draftAfterRemote.status === 'open' ? draftAfterRemote.content : '', 'local draft');
    await assert.rejects(first.saveDraft({ showError: true }), /./);
    assert.equal(selectEditDirty(first.getSnapshot()), true);
    const failedDraft = first.getSnapshot().draft;
    assert.equal(failedDraft.status === 'open' ? failedDraft.save.status : '', 'error');
    assert.equal(selectEditSaveError(first.getSnapshot())?.code, 'VERSION_CONFLICT');
    assert.equal(await first.discardEditDraftAndReload(), true);
    assert.equal(selectEditDirty(first.getSnapshot()), false);
    assert.equal(selectDocument(first.getSnapshot())?.content, 'remote version');
    first.dismissEditSaveError();
    first.dismissError();

    // Explicit send goes through the host conversation bridge and both surfaces see sent.
    const sendDoc = selectDocument(first.getSnapshot())!;
    const sendComment = await first.addComment({
      quote: 'remote',
      body: 'send this',
      anchor: { from: 0, to: 6, version: sendDoc.version },
    });
    assert.ok(sendComment);
    await first.sendComments('current');
    await waitFor(
      () =>
        selectComments(first.getSnapshot()).some(
          (item) => item.id === sendComment.id && item.status === 'sent',
        ) &&
        selectComments(second.getSnapshot()).some(
          (item) => item.id === sendComment.id && item.status === 'sent',
        ),
      'both surfaces did not observe the sent state',
    );

    // Deleting the document closes both open sessions; a new one reopens cleanly.
    await api1.request('deleteDocument', { docId, operationId: 'delete-integration' });
    await waitFor(() => {
      const left = first.getSnapshot().load;
      const right = second.getSnapshot().load;
      return (
        left.status === 'error' &&
        right.status === 'error' &&
        left.error.code === 'DOCUMENT_NOT_FOUND' &&
        right.error.code === 'DOCUMENT_NOT_FOUND'
      );
    }, 'both surfaces did not observe the deleted document');

    first.dispose();
    second.dispose();
    const reopened = makeController(makeApi());
    try {
      await reopened.openDocument(docId);
      const missing = reopened.getSnapshot().load;
      assert.equal(missing.status, 'error');
      assert.equal(missing.status === 'error' ? missing.error.code : '', 'DOCUMENT_NOT_FOUND');
      const replacement = await makeApi().request('createDocument', {
        content: 'fresh document',
        operationId: 'integration-create-2',
      });
      await reopened.openDocument(replacement.id);
      assert.equal(selectDocument(reopened.getSnapshot())?.content, 'fresh document');
    } finally {
      reopened.dispose();
    }
  } finally {
    first.dispose();
    second.dispose();
    host.close();
    services.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('a real two-window draft survives missing or failed remote reads until explicit discard', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-draft-recovery-'));
  const services = createServices(home);
  const host = createHostApi({
    kernel: services.kernel,
    prompt: async () => ({ accepted: true }),
    resolveTarget: async () => ({ sessionId: 'session-1' }),
  });
  let failNextRead = false;
  const makeApi = (): ReviewApi =>
    createReviewApi({
      request: async <K extends ReviewApiMethod>(
        method: K,
        args: ReviewApiRequestMap[K],
      ): Promise<ReviewApiResultMap[K]> => {
        if (method === 'readDocument' && failNextRead) {
          failNextRead = false;
          throw Object.assign(new Error('offline'), { code: 'REQUEST_FAILED' });
        }
        return host.dispatch(method, args);
      },
      subscribeChanges: (listener, onStatus) => {
        onStatus?.('connected');
        return services.subscribeChanges((event) => {
          if (event.type === 'changed') {
            listener({
              type: 'changed',
              documentId: event.documentId,
              ...(typeof event.revision === 'number' ? { revision: event.revision } : {}),
              ...(event.deleted ? { deleted: true } : {}),
              kinds: event.kinds,
            });
          } else listener({ type: 'tree.changed', treeRevision: event.treeRevision });
        });
      },
    });
  let id = 0;
  const deletedEvents: string[] = [];
  const makeController = (
    api: ReviewApi,
    onDeleted: (docId: string) => void = () => {},
  ): DocumentSessionController =>
    createDocumentSessionController({
      review: api,
      getEnvironment: () => ({
        sessionId: 'session-1',
        canCopy: false,
        canSend: false,
        canCreate: false,
        conversation: null,
      }),
      requestId: () => `draft-op-${++id}`,
      enableChangeSync: true,
      changeSync: { debounceMs: 0, isHidden: () => false },
      onDocumentDeleted: onDeleted,
      autosaveDelayMs: 0,
    });
  const first = makeController(makeApi(), (docId) => deletedEvents.push(docId));
  const second = makeController(makeApi());
  try {
    const created = await host.dispatch('createDocument', {
      content: 'original body',
      operationId: 'draft-create',
    });
    const docId = created.id;
    await first.openDocument(docId);
    await second.openDocument(docId);
    await waitFor(
      () => selectDocument(first.getSnapshot())?.id === docId,
      'the first window did not load the document',
    );
    assert.equal(first.startEditing(), true);
    first.updateDraft('local draft to keep');
    assert.equal(selectEditDirty(first.getSnapshot()), true);

    // A failed refresh keeps the draft and reports a recoverable remote state.
    failNextRead = true;
    await assert.rejects(first.reload(), /offline/);
    let snapshot = first.getSnapshot();
    assert.equal(
      snapshot.draft.status === 'open' ? snapshot.draft.content : '',
      'local draft to keep',
    );
    assert.equal(selectRemoteFailure(snapshot)?.code, 'REQUEST_FAILED');
    assert.equal(selectEditDirty(snapshot), true);

    // The other window deletes the document; the editor keeps the local text.
    await makeApi().request('deleteDocument', { docId, operationId: 'draft-delete' });
    await waitFor(
      () => selectRemoteFailure(first.getSnapshot())?.code === 'DOCUMENT_NOT_FOUND',
      'the first window did not record the remote deletion',
    );
    snapshot = first.getSnapshot();
    assert.equal(snapshot.load.status, 'ready');
    assert.equal(
      snapshot.draft.status === 'open' ? snapshot.draft.content : '',
      'local draft to keep',
    );
    assert.equal(selectDocument(snapshot)?.content, 'original body');
    assert.deepEqual(deletedEvents, [], 'the protected draft must not navigate away');
    await assert.rejects(first.saveDraft({ showError: true }), /./);
    const protectedDraft = first.getSnapshot().draft;
    assert.equal(
      protectedDraft.status === 'open' ? protectedDraft.content : '',
      'local draft to keep',
    );
    assert.equal(first.discardEditDraft(), true);
    assert.equal(first.getSnapshot().draft.status, 'closed');
    await first.reload().catch(() => null);
    await waitFor(
      () => first.getSnapshot().load.status === 'error',
      'the deleted document state did not surface after explicit discard',
    );
    assert.deepEqual(deletedEvents, [docId]);
    second.dispose();
  } finally {
    first.dispose();
    host.close();
    services.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('a real kernel replays an uncertain comment retry without duplicates and survives a sync failure', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-session-remediation-'));
  const services = createServices(home);
  const host = createHostApi({
    kernel: services.kernel,
    prompt: async () => ({ accepted: true }),
    resolveTarget: async () => ({ sessionId: 'session-1' }),
  });
  try {
    const created = await host.dispatch('createDocument', {
      content: 'hello world',
      operationId: 'remediation-create',
    });
    const docId = created.id;
    let dropCreateResponse = false;
    let failNextRead = false;
    const createOperationIds: string[] = [];
    async function request<K extends ReviewApiMethod>(
      method: K,
      args: ReviewApiRequestMap[K],
    ): Promise<ReviewApiResultMap[K]> {
      if (method === 'readDocument' && failNextRead) {
        failNextRead = false;
        throw Object.assign(new Error('sync failed'), { code: 'REQUEST_FAILED' });
      }
      if (method === 'createComment') {
        const input = args as ReviewApiRequestMap['createComment'];
        createOperationIds.push(input.operationId ?? '');
      }
      const result = await host.dispatch(method, args);
      if (method === 'createComment' && dropCreateResponse) {
        dropCreateResponse = false;
        throw Object.assign(new Error('lost response'), { code: 'REQUEST_FAILED' });
      }
      return result;
    }
    const api = createReviewApi({ request });
    let uiId = 0;
    const controller = createDocumentSessionController({
      review: api,
      getEnvironment: () => ({
        sessionId: 'session-1',
        canCopy: false,
        canSend: false,
        canCreate: false,
        conversation: null,
      }),
      requestId: () => `ui-${++uiId}`,
      autosaveDelayMs: 0,
    });
    try {
      await controller.openDocument(docId);
      const comment = {
        quote: 'hello',
        body: 'note',
        anchor: { from: 0, to: 5, version: 0 },
      };
      // The kernel commits the comment, but its response is lost in transit.
      dropCreateResponse = true;
      assert.equal(await controller.addComment(comment), null);
      assert.equal(selectError(controller.getSnapshot())?.code, 'REQUEST_FAILED');
      assert.equal(services.space.readDocument(docId)?.comments.length, 1);

      // Retrying the same business intent replays the original operation id.
      const replayed = await controller.addComment(comment);
      assert.ok(replayed);
      assert.equal(createOperationIds.length, 2);
      assert.equal(createOperationIds[1], createOperationIds[0]);
      assert.equal(services.space.readDocument(docId)?.comments.length, 1);
      assert.equal(selectComments(controller.getSnapshot()).length, 1);

      // A committed mutation followed by a failed refresh stays successful.
      const current = selectDocument(controller.getSnapshot())!;
      failNextRead = true;
      const second = await controller.addComment({
        quote: 'world',
        body: 'second',
        anchor: { from: 6, to: 11, version: current.version },
      });
      assert.ok(second, 'the committed comment survives the failed refresh');
      assert.equal(controller.getSnapshot().syncError?.code, 'REQUEST_FAILED');
      assert.equal(selectError(controller.getSnapshot()), null);
      assert.equal(selectComments(controller.getSnapshot()).length, 1);
      assert.equal(services.space.readDocument(docId)?.comments.length, 2);

      await controller.reload();
      assert.equal(controller.getSnapshot().syncError, null);
      assert.equal(selectComments(controller.getSnapshot()).length, 2);
      assert.equal(services.space.readDocument(docId)?.comments.length, 2);
    } finally {
      controller.dispose();
    }
  } finally {
    host.close();
    services.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('a lost send response with a failed reload reuses the original intent and does not create another conversation', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-send-intent-'));
  const services = createServices(home);
  let prompts = 0;
  let sessionCreations = 0;
  const host = createHostApi({
    kernel: services.kernel,
    prompt: async () => {
      prompts += 1;
      return { accepted: true };
    },
    resolveTarget: async () => {
      sessionCreations += 1;
      return { sessionId: `session-${sessionCreations}`, created: true };
    },
  });
  try {
    const created = await host.dispatch('createDocument', {
      content: 'hello world',
      operationId: 'seed-doc',
    });
    const docId = created.id;
    const comment = await host.dispatch('createComment', {
      docId,
      quote: 'hello',
      body: 'please revise',
      anchor: { from: 0, to: 5, version: 0 },
      operationId: 'seed-comment',
    });
    let failNextRead = false;
    let dropNextSendResponse = false;
    const seenSendIds: string[] = [];
    let uiId = 0;
    const environment: DocumentSessionEnvironment = {
      sessionId: null,
      canCopy: false,
      canSend: true,
      canCreate: true,
      conversation: {
        canCreate: true,
        send: async (request) => {
          seenSendIds.push(request.requestId);
          const result = await host.dispatch('sendComments', {
            docId: request.documentId,
            commentIds: request.commentIds,
            ...(request.conversationId ? { sessionId: request.conversationId } : {}),
            ...(request.createConversation ? { forceNew: true } : {}),
            ...(request.excludeConversationId
              ? { newSessionFrom: request.excludeConversationId }
              : {}),
            operationId: request.requestId,
          });
          if (dropNextSendResponse) {
            dropNextSendResponse = false;
            throw Object.assign(new Error('response lost'), { code: 'REQUEST_FAILED' });
          }
          return {
            requestId: result.requestId,
            status: result.status,
            ...(result.sessionId ? { conversationId: result.sessionId } : {}),
            ...(result.createdSession ? { createdConversation: true } : {}),
          };
        },
      },
    };
    const request = async <K extends ReviewApiMethod>(
      method: K,
      args: ReviewApiRequestMap[K],
      _options?: { signal?: AbortSignal },
    ): Promise<ReviewApiResultMap[K]> => {
      if (method === 'readDocument' && failNextRead) {
        failNextRead = false;
        throw Object.assign(new Error('refresh failed'), { code: 'REQUEST_FAILED' });
      }
      return host.dispatch(method, args);
    };
    const controller = createDocumentSessionController({
      review: createReviewApi({ request }),
      getEnvironment: () => environment,
      requestId: () => `ui-${++uiId}`,
      autosaveDelayMs: 0,
    });
    try {
      await controller.openDocument(docId);
      failNextRead = true;
      dropNextSendResponse = true;
      assert.equal(await controller.sendComments('new'), null);
      assert.equal(controller.getSnapshot().lastError?.code, 'REQUEST_FAILED');
      assert.equal(controller.getSnapshot().syncError?.code, 'REQUEST_FAILED');
      assert.equal(selectComments(controller.getSnapshot())[0]?.status, 'pending');
      assert.equal(services.space.readDocument(docId)?.comments[0]?.status, 'sent');
      assert.equal(prompts, 1);
      assert.equal(sessionCreations, 1);

      // The client still sees the old pending snapshot and retries explicitly.
      const retried = (await controller.sendComments('new')) as {
        requestId?: string;
        status?: string;
      } | null;
      assert.equal(retried?.status, 'sent');
      assert.equal(seenSendIds.length, 2);
      assert.equal(seenSendIds[1], seenSendIds[0]);
      assert.equal(retried?.requestId, seenSendIds[0]);
      assert.equal(prompts, 1, 'the host replays the recorded send without prompting again');
      assert.equal(sessionCreations, 1, 'the replay must not create another conversation');
      assert.equal(selectComments(controller.getSnapshot())[0]?.status, 'sent');
      assert.equal(controller.getSnapshot().lastError, null);
      assert.equal(controller.getSnapshot().syncError, null);
      assert.equal(services.space.readDocument(docId)?.comments[0]?.status, 'sent');
      assert.equal(comment.id.length > 0, true);
    } finally {
      controller.dispose();
    }
  } finally {
    host.close();
    services.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('a lost send response confirmed by a successful reload is not reported as a failure', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-send-reconciled-'));
  const services = createServices(home);
  let prompts = 0;
  const host = createHostApi({
    kernel: services.kernel,
    prompt: async () => {
      prompts += 1;
      return { accepted: true };
    },
    resolveTarget: async () => ({ sessionId: 'session-1', created: true }),
  });
  try {
    const created = await host.dispatch('createDocument', {
      content: 'hello world',
      operationId: 'seed-doc',
    });
    const docId = created.id;
    await host.dispatch('createComment', {
      docId,
      quote: 'hello',
      body: 'please revise',
      anchor: { from: 0, to: 5, version: 0 },
      operationId: 'seed-comment',
    });
    let dropSendResponse = false;
    let sendCalls = 0;
    let uiId = 0;
    const environment: DocumentSessionEnvironment = {
      sessionId: null,
      canCopy: false,
      canSend: true,
      canCreate: true,
      conversation: {
        canCreate: true,
        send: async (request) => {
          sendCalls += 1;
          const result = await host.dispatch('sendComments', {
            docId: request.documentId,
            commentIds: request.commentIds,
            ...(request.conversationId ? { sessionId: request.conversationId } : {}),
            ...(request.createConversation ? { forceNew: true } : {}),
            operationId: request.requestId,
          });
          if (dropSendResponse) {
            dropSendResponse = false;
            throw Object.assign(new Error('response lost'), { code: 'REQUEST_FAILED' });
          }
          return {
            requestId: result.requestId,
            status: result.status,
            ...(result.sessionId ? { conversationId: result.sessionId } : {}),
            ...(result.createdSession ? { createdConversation: true } : {}),
          };
        },
      },
    };
    const controller = createDocumentSessionController({
      review: createReviewApi({ request: (method, args) => host.dispatch(method, args) }),
      getEnvironment: () => environment,
      requestId: () => `ui-${++uiId}`,
      autosaveDelayMs: 0,
    });
    try {
      await controller.openDocument(docId);
      dropSendResponse = true;
      assert.equal(await controller.sendComments('new'), null);
      assert.equal(selectComments(controller.getSnapshot())[0]?.status, 'sent');
      assert.equal(controller.getSnapshot().lastError, null);
      assert.equal(controller.getSnapshot().syncError, null);
      assert.equal(prompts, 1);
      assert.equal(sendCalls, 1);
      // A repeated send has no pending comments and must not reach the host again.
      assert.equal(await controller.sendComments('new'), null);
      assert.equal(sendCalls, 1);
      assert.equal(prompts, 1);
    } finally {
      controller.dispose();
    }
  } finally {
    host.close();
    services.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('a confirmed unknown delivery stays explicitly retryable with a new send intent', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-send-unknown-'));
  const services = createServices(home);
  let promptCalls = 0;
  let rejectPrompt = true;
  const host = createHostApi({
    kernel: services.kernel,
    prompt: async () => {
      promptCalls += 1;
      if (rejectPrompt) throw new Error('host prompt failed');
      return { accepted: true };
    },
    resolveTarget: async () => ({ sessionId: 'session-1', created: true }),
  });
  try {
    const created = await host.dispatch('createDocument', {
      content: 'hello world',
      operationId: 'seed-doc',
    });
    const docId = created.id;
    await host.dispatch('createComment', {
      docId,
      quote: 'hello',
      body: 'please revise',
      anchor: { from: 0, to: 5, version: 0 },
      operationId: 'seed-comment',
    });
    const ids: string[] = [];
    let uiId = 0;
    const environment: DocumentSessionEnvironment = {
      sessionId: null,
      canCopy: false,
      canSend: true,
      canCreate: true,
      conversation: {
        canCreate: true,
        send: async (request) => {
          ids.push(request.requestId);
          const result = await host.dispatch('sendComments', {
            docId: request.documentId,
            commentIds: request.commentIds,
            ...(request.conversationId ? { sessionId: request.conversationId } : {}),
            ...(request.createConversation ? { forceNew: true } : {}),
            operationId: request.requestId,
          });
          return {
            requestId: result.requestId,
            status: result.status,
            ...(result.sessionId ? { conversationId: result.sessionId } : {}),
            ...(result.createdSession ? { createdConversation: true } : {}),
          };
        },
      },
    };
    const controller = createDocumentSessionController({
      review: createReviewApi({ request: (method, args) => host.dispatch(method, args) }),
      getEnvironment: () => environment,
      requestId: () => `ui-${++uiId}`,
      autosaveDelayMs: 0,
    });
    try {
      await controller.openDocument(docId);
      const first = (await controller.sendComments('new')) as {
        requestId?: string;
        status?: string;
        conversationId?: string;
      } | null;
      assert.equal(first?.status, 'unknown');
      assert.equal(selectComments(controller.getSnapshot())[0]?.status, 'unknown');
      assert.equal(controller.getSnapshot().lastError, null);
      assert.equal(promptCalls, 1);
      assert.equal(services.space.readDocument(docId)?.comments[0]?.status, 'unknown');

      // The host has now confirmed the unknown delivery and the created session.
      environment.sessionId = first?.conversationId ?? 'session-1';
      rejectPrompt = false;
      const retried = (await controller.sendComments('current')) as {
        requestId?: string;
        status?: string;
      } | null;
      assert.equal(retried?.status, 'sent');
      assert.equal(ids.length, 2);
      assert.notEqual(
        ids[1],
        ids[0],
        'a confirmed unknown delivery retry is a new explicit intent',
      );
      assert.equal(promptCalls, 2, 'the explicit retry prompts once after confirmed unknown');
      assert.equal(selectComments(controller.getSnapshot())[0]?.status, 'sent');
      assert.equal(controller.getSnapshot().lastError, null);
    } finally {
      controller.dispose();
    }
  } finally {
    host.close();
    services.close();
    rmSync(home, { recursive: true, force: true });
  }
});

test('a lost response whose host outcome is confirmed unknown replays once, then retries as a new intent', async () => {
  const home = mkdtempSync(path.join(tmpdir(), 'cospace-send-unknown-lost-'));
  const services = createServices(home);
  let promptCalls = 0;
  let acceptPrompt = false;
  let sessionCreations = 0;
  const host = createHostApi({
    kernel: services.kernel,
    prompt: async () => {
      promptCalls += 1;
      if (!acceptPrompt) throw new Error('host prompt failed');
      return { accepted: true };
    },
    resolveTarget: async () => {
      sessionCreations += 1;
      return { sessionId: `session-${sessionCreations}`, created: true };
    },
  });
  try {
    const created = await host.dispatch('createDocument', {
      content: 'hello world',
      operationId: 'seed-doc',
    });
    const docId = created.id;
    await host.dispatch('createComment', {
      docId,
      quote: 'hello',
      body: 'please revise',
      anchor: { from: 0, to: 5, version: 0 },
      operationId: 'seed-comment',
    });
    let failNextRead = false;
    let dropNextSendResponse = false;
    const sendIds: string[] = [];
    let uiId = 0;
    const environment: DocumentSessionEnvironment = {
      sessionId: null,
      canCopy: false,
      canSend: true,
      canCreate: true,
      conversation: {
        canCreate: true,
        send: async (request) => {
          sendIds.push(request.requestId);
          const result = await host.dispatch('sendComments', {
            docId: request.documentId,
            commentIds: request.commentIds,
            ...(request.conversationId ? { sessionId: request.conversationId } : {}),
            ...(request.createConversation ? { forceNew: true } : {}),
            operationId: request.requestId,
          });
          if (dropNextSendResponse) {
            dropNextSendResponse = false;
            throw Object.assign(new Error('response lost'), { code: 'REQUEST_FAILED' });
          }
          return {
            requestId: result.requestId,
            status: result.status,
            ...(result.sessionId ? { conversationId: result.sessionId } : {}),
            ...(result.createdSession ? { createdConversation: true } : {}),
          };
        },
      },
    };
    const controller = createDocumentSessionController({
      review: createReviewApi({
        request: async (method, args) => {
          if (method === 'readDocument' && failNextRead) {
            failNextRead = false;
            throw Object.assign(new Error('refresh failed'), { code: 'REQUEST_FAILED' });
          }
          return host.dispatch(method, args);
        },
      }),
      getEnvironment: () => environment,
      requestId: () => `ui-${++uiId}`,
      autosaveDelayMs: 0,
    });
    try {
      await controller.openDocument(docId);
      failNextRead = true;
      dropNextSendResponse = true;
      assert.equal(await controller.sendComments('new'), null);
      // Client only knows its transport failed; the server has recorded unknown.
      assert.equal(controller.getSnapshot().lastError?.code, 'REQUEST_FAILED');
      assert.equal(selectComments(controller.getSnapshot())[0]?.status, 'pending');
      assert.equal(services.space.readDocument(docId)?.comments[0]?.status, 'unknown');
      assert.equal(promptCalls, 1);
      assert.equal(sessionCreations, 1);

      // Same client intent: the original operation replays the recorded unknown
      // result without prompting or creating another conversation.
      const replayed = (await controller.sendComments('new')) as {
        requestId?: string;
        status?: string;
        conversationId?: string;
      } | null;
      assert.equal(replayed?.status, 'unknown');
      assert.equal(sendIds[1], sendIds[0]);
      assert.equal(promptCalls, 1);
      assert.equal(sessionCreations, 1);
      assert.equal(selectComments(controller.getSnapshot())[0]?.status, 'unknown');
      assert.equal(controller.getSnapshot().lastError, null);
      assert.equal(controller.getSnapshot().syncError, null);

      // The delivery is now confirmed unknown, so explicit retry uses a new
      // operation id and the Phase 3 explicit retry path.
      environment.sessionId = replayed?.conversationId ?? 'session-1';
      acceptPrompt = true;
      const explicit = (await controller.sendComments('current')) as {
        requestId?: string;
        status?: string;
      } | null;
      assert.equal(explicit?.status, 'sent');
      assert.notEqual(sendIds[2], sendIds[0]);
      assert.equal(promptCalls, 2);
      assert.equal(sessionCreations, 1);
      assert.equal(selectComments(controller.getSnapshot())[0]?.status, 'sent');
      assert.equal(services.space.readDocument(docId)?.comments[0]?.status, 'sent');
    } finally {
      controller.dispose();
    }
  } finally {
    host.close();
    services.close();
    rmSync(home, { recursive: true, force: true });
  }
});
