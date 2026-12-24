/**
 * Framework-independent controller for one review document session.
 *
 * The controller owns client business state and the lifecycle of asynchronous
 * operations: loading and switching documents, the local editor draft and its
 * saves, comment/suggestion operations, error state and change-feed recovery.
 * It depends only on the typed Review API contract and a small host-neutral
 * environment port, never on React, the DOM, storage or a host runtime.
 *
 * All state transitions live in `document-session-state.ts`. This module only
 * decides when a transition is legal, attaches generation/ownership tokens to
 * asynchronous results and releases resources on dispose.
 */
import type {
  ConversationBridge,
  ReviewApi,
  ReviewApiResultMap,
  ReviewChangeEvent,
  ReviewCommentResult,
  ReviewDocument,
} from '@cospace/adapter-contract';
import { createId as createOperationId } from '@cospace/id';
import {
  createDocumentChangeSync,
  type ChangeSyncFailure,
  type Request as ChangeSyncRequest,
} from './document-change-sync.ts';
import {
  acceptDocumentSnapshot,
  acceptMutationSnapshot,
  beginDocumentLoad,
  beginDraftSave,
  beginOperationState,
  clearDraftSaveError,
  clearLastErrorState,
  closeDraftState,
  createDocumentSessionState,
  dismissSessionErrorState,
  failDocumentLoad,
  finishDraftSaveFailure,
  finishDraftSaveSuccess,
  finishOperationState,
  freezeSessionSnapshot,
  keepDraftOverRemote,
  markDocumentDeleted,
  markDraftRemoteFailure,
  markInputPending,
  selectEditDirty,
  openDocumentState,
  resetDraftFromDocument,
  selectRevision,
  sessionError,
  setSessionErrorState,
  setSyncErrorState,
  settleSavedState as settleSavedStateTransition,
  startEditingState,
  toSessionError,
  updateDraftState,
  assertSessionInvariants,
  type DocumentSessionSnapshot,
} from './document-session-state.ts';

export type { DocumentSessionSnapshot, SessionError } from './document-session-state.ts';

/** Host-neutral environment read fresh for each user-triggered action. */
export interface DocumentSessionEnvironment {
  sessionId: string | null;
  canCopy: boolean;
  canSend: boolean;
  canCreate: boolean;
  conversation: ConversationBridge | null;
  clipboard?: { writeText?(text: string): Promise<void> };
  /** Builds the localized copy-fallback prompt for the given comments. */
  formatCopyPrompt?: (docId: string, commentIds: string[]) => string;
}

export type SendMode = 'current' | 'new' | 'copy' | 'unavailable';

export interface SessionTreeSnapshot {
  treeRevision: number;
  documents: Array<{ id: string; revision?: number }>;
}

export interface SessionTimerSet {
  setTimeout(callback: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimeout(handle: ReturnType<typeof setTimeout>): void;
}

export interface DocumentSessionChangeSyncOptions {
  debounceMs?: number;
  delayMs?: number;
  maxDelayMs?: number;
  isHidden?: () => boolean;
  receiveWhileHidden?: boolean;
  timers?: SessionTimerSet;
}

export interface DocumentSessionControllerOptions {
  review: Pick<ReviewApi, 'request'> & { subscribeChanges?: ReviewApi['subscribeChanges'] };
  getEnvironment: () => DocumentSessionEnvironment;
  /** Injected for deterministic tests; defaults to the shared id factory. */
  requestId?: () => string;
  /** The shared change feed is mounted only by surfaces that already subscribed to it. */
  enableChangeSync?: boolean;
  changeSync?: DocumentSessionChangeSyncOptions;
  onListRefresh?: (
    snapshot?: SessionTreeSnapshot,
  ) => Promise<Array<{ id: string; revision?: number }> | void> | void;
  onDocumentDeleted?: (docId: string) => void;
  onFailure?: (failure: ChangeSyncFailure) => void;
  /** Debounce for automatic editor saves; 0 disables automatic saves (tests drive them). */
  autosaveDelayMs?: number;
  timers?: SessionTimerSet;
}

export interface DocumentSessionController {
  getSnapshot(): DocumentSessionSnapshot;
  subscribe(listener: () => void): () => void;
  openDocument(docId: string | null): Promise<void>;
  reload(docId?: string): Promise<ReviewDocument | null>;
  startEditing(): boolean;
  inputPending(): void;
  flushEditor(
    snapshot: () => string | null | Promise<string | null>,
    options?: { showError?: boolean },
  ): Promise<boolean>;
  updateDraft(content: string): void;
  saveDraft(options?: { showError?: boolean }): Promise<boolean>;
  switchToReview(snapshot?: () => string | null | Promise<string | null>): Promise<boolean>;
  discardEditDraftAndReload(): Promise<boolean>;
  discardEditDraft(): boolean;
  keepEditDraft(): void;
  dismissEditSaveError(): void;
  settleSavedState(): void;
  decide(suggestionId: string, decision: 'accept' | 'reject'): Promise<unknown | null>;
  addComment(input: {
    quote: string;
    body: string;
    anchor: { from: number; to: number; version: number };
  }): Promise<ReviewCommentResult | null>;
  deleteComment(commentId: string): Promise<boolean>;
  sendComments(mode?: SendMode): Promise<unknown | null>;
  dismissError(): void;
  handleChangeEvent(event: ReviewChangeEvent): Promise<void> | undefined;
  dispose(): void;
}

interface OperationEntry {
  token: number;
  promise: Promise<unknown>;
}

interface DraftSaveLoop {
  draftId: number;
  showError: boolean;
  promise: Promise<boolean>;
}

interface SessionOwner {
  readonly docId: string;
  readonly generation: number;
}

interface DraftOwner extends SessionOwner {
  readonly draftId: number;
}

type IntentOwner =
  | { readonly kind: 'draft'; readonly draftId: number }
  | { readonly kind: 'operation'; readonly token: number };

interface IntentRecord {
  readonly docId: string;
  readonly fingerprint: string;
  readonly operationId: string;
  readonly owner: IntentOwner;
}

interface IntentClaim {
  readonly mapKey: string;
  readonly operationId: string;
  readonly owner: IntentOwner;
}

function draftIntentOwner(draftId: number): IntentOwner {
  return { kind: 'draft', draftId };
}

function operationIntentOwner(token: number): IntentOwner {
  return { kind: 'operation', token };
}

function sameIntentOwner(left: IntentOwner, right: IntentOwner): boolean {
  switch (left.kind) {
    case 'draft':
      return right.kind === 'draft' && left.draftId === right.draftId;
    case 'operation':
      return right.kind === 'operation' && left.token === right.token;
  }
}

function protectsLocalDraft(state: DocumentSessionSnapshot): boolean {
  return selectEditDirty(state);
}

const defaultTimers: SessionTimerSet = {
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) => clearTimeout(handle),
};

/**
 * Errors that prove the host rejected the request and did not commit it.
 * Retrying the same user intent after one of these is a new intent; transport
 * failures and unknown outcomes keep the original operation id for a safe replay.
 */
const DEFINITE_OPERATION_ERRORS = new Set([
  'INVALID_INPUT',
  'VERSION_CONFLICT',
  'SUGGESTION_CONFLICT',
  'DECISION_CONFLICT',
  'COMMENT_NOT_FOUND',
  'COMMENT_BUSY',
  'COMMENT_NOT_SENDABLE',
  'DOCUMENT_NOT_FOUND',
  'OPERATION_ID_CONFLICT',
  'EDIT_REQUIRES_UNANNOTATED_DOCUMENT',
  'EDITOR_NOT_READY',
  'TREE_CONFLICT',
]);

function keepsIntentAfterFailure(error: unknown): boolean {
  const { code } = toSessionError(error);
  return !DEFINITE_OPERATION_ERRORS.has(code);
}

/** Create the single owner of client document-session business state. */
export function createDocumentSessionController(
  options: DocumentSessionControllerOptions,
): DocumentSessionController {
  const { review } = options;
  if (typeof review?.request !== 'function')
    throw new TypeError('DocumentSessionController requires a typed Review API client');
  const requestId = options.requestId ?? (() => createOperationId());
  const timers = options.timers ?? defaultTimers;
  const autosaveDelayMs = options.autosaveDelayMs ?? 700;

  let state = createDocumentSessionState();
  let disposed = false;
  let nextDraftId = 1;
  let nextOperationToken = 1;
  let activeSave: DraftSaveLoop | null = null;
  let autosaveTimer: ReturnType<typeof setTimeout> | null = null;
  let activeLoadAbort: AbortController | null = null;
  let latestLoad: { requestId: number; promise: Promise<ReviewDocument | null> } | null = null;
  const listeners = new Set<() => void>();
  const inFlight = new Map<string, OperationEntry>();
  const intents = new Map<string, IntentRecord>();

  function commit(next: DocumentSessionSnapshot): void {
    if (disposed || next === state) return;
    assertSessionInvariants(next);
    state = freezeSessionSnapshot(next);
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // A subscriber must not be able to break the session transition.
      }
    }
  }

  function clearAutosaveTimer(): void {
    if (autosaveTimer === null) return;
    timers.clearTimeout(autosaveTimer);
    autosaveTimer = null;
  }

  function scheduleAutosave(): void {
    clearAutosaveTimer();
    if (disposed || autosaveDelayMs <= 0) return;
    if (state.draft.status !== 'open') return;
    if (state.draft.inputPending || state.draft.remote || state.draft.remoteFailure) return;
    if (state.draft.content === state.draft.baseContent) return;
    const draftId = state.draft.id;
    autosaveTimer = timers.setTimeout(() => {
      autosaveTimer = null;
      if (disposed || state.draft.status !== 'open' || state.draft.id !== draftId) return;
      if (state.draft.inputPending || state.draft.remote || state.draft.remoteFailure) return;
      if (state.draft.content === state.draft.baseContent) return;
      void saveDraft().catch(() => {});
    }, autosaveDelayMs);
  }

  function claimIntent(
    key: string,
    docId: string,
    fingerprint: string,
    owner: IntentOwner,
  ): IntentClaim {
    // The intent identity includes operation kind, document and normalized
    // request parameters, so unrelated intents never share or clear an id.
    const mapKey = `${key}\u0000${docId}\u0000${fingerprint}`;
    const prior = intents.get(mapKey);
    if (prior) {
      if (!sameIntentOwner(prior.owner, owner)) intents.set(mapKey, { ...prior, owner });
      return { mapKey, operationId: prior.operationId, owner };
    }
    const operationId = requestId();
    intents.set(mapKey, { docId, fingerprint, operationId, owner });
    return { mapKey, operationId, owner };
  }

  function releaseIntent(claim: IntentClaim): void {
    const prior = intents.get(claim.mapKey);
    if (
      prior &&
      prior.operationId === claim.operationId &&
      sameIntentOwner(prior.owner, claim.owner)
    )
      intents.delete(claim.mapKey);
  }

  function rejectIntent(claim: IntentClaim): void {
    const prior = intents.get(claim.mapKey);
    if (prior && sameIntentOwner(prior.owner, claim.owner)) intents.delete(claim.mapKey);
  }

  function rejectIntentsOwnedBy(owner: IntentOwner): void {
    for (const [mapKey, record] of intents)
      if (sameIntentOwner(record.owner, owner)) intents.delete(mapKey);
  }

  function resetInFlight(): void {
    inFlight.clear();
    activeSave = null;
    clearAutosaveTimer();
  }

  function abortActiveLoad(): void {
    if (!activeLoadAbort) return;
    try {
      activeLoadAbort.abort();
    } catch {
      // An already settled AbortController is harmless.
    }
    activeLoadAbort = null;
  }

  function currentOwner(): SessionOwner | null {
    if (disposed || state.docId === null) return null;
    return { docId: state.docId, generation: state.sessionGeneration };
  }

  function ownsSession(owner: SessionOwner): boolean {
    return !disposed && state.docId === owner.docId && state.sessionGeneration === owner.generation;
  }

  function currentDraftOwner(owner: SessionOwner): DraftOwner | null {
    if (!ownsSession(owner) || state.draft.status !== 'open') return null;
    return { ...owner, draftId: state.draft.id };
  }

  function ownsDraft(owner: DraftOwner): boolean {
    return ownsSession(owner) && state.draft.status === 'open' && state.draft.id === owner.draftId;
  }

  function runOperation<T>(
    key: string,
    run: (token: number) => Promise<T | null>,
  ): Promise<T | null> {
    if (disposed) return Promise.resolve(null);
    const existing = inFlight.get(key);
    if (existing) return existing.promise as Promise<T | null>;
    if (state.operations.active[key] !== undefined) return Promise.resolve(null);
    const token = nextOperationToken++;
    commit(clearLastErrorState(beginOperationState(state, key, token)));
    const entry: OperationEntry = { token, promise: Promise.resolve(null) };
    const promise = (async () => {
      try {
        return await run(token);
      } catch (error) {
        if (!disposed) {
          if (!keepsIntentAfterFailure(error)) rejectIntentsOwnedBy(operationIntentOwner(token));
          if (state.operations.active[key] === token)
            commit(setSessionErrorState(state, toSessionError(error)));
        }
        return null;
      } finally {
        if (inFlight.get(key) === entry) inFlight.delete(key);
        if (!disposed && state.operations.active[key] === token)
          commit(finishOperationState(state, key, token));
      }
    })();
    entry.promise = promise;
    inFlight.set(key, entry);
    return promise;
  }

  function markDeleted(docId: string): void {
    if (disposed || state.docId !== docId) return;
    if (state.load.status === 'error' && state.load.error.code === 'DOCUMENT_NOT_FOUND') return;
    if (protectsLocalDraft(state)) {
      // A local draft is only discarded by an explicit user action. Keep the
      // editor and its text available for copying until then.
      commit(
        markDraftRemoteFailure(
          state,
          docId,
          toSessionError(sessionError('DOCUMENT_NOT_FOUND', 'Document not found')),
        ),
      );
      return;
    }
    abortActiveLoad();
    latestLoad = null;
    resetInFlight();
    commit(
      markDocumentDeleted(
        state,
        docId,
        toSessionError(sessionError('DOCUMENT_NOT_FOUND', 'Document not found')),
      ),
    );
    options.onDocumentDeleted?.(docId);
  }

  function reload(requestedDocId?: string): Promise<ReviewDocument | null> {
    if (disposed) return Promise.resolve(null);
    const docId = state.docId;
    if (docId === null) return Promise.resolve(null);
    if (requestedDocId !== undefined && requestedDocId !== docId) return Promise.resolve(null);
    const wasReady = state.load.status === 'ready';
    const began = beginDocumentLoad(state, docId);
    if (began === state) return Promise.resolve(null);
    commit(began);
    const requestId = state.loadRequestId;
    const generation = state.sessionGeneration;
    abortActiveLoad();
    const controller = typeof AbortController === 'undefined' ? null : new AbortController();
    activeLoadAbort = controller;
    const promise = (async (): Promise<ReviewDocument | null> => {
      let reviewDocument: ReviewDocument | null | undefined;
      try {
        reviewDocument = await review.request(
          'readDocument',
          { docId },
          controller ? { signal: controller.signal } : undefined,
        );
      } catch (error) {
        if (activeLoadAbort === controller) activeLoadAbort = null;
        if (
          disposed ||
          state.docId !== docId ||
          state.sessionGeneration !== generation ||
          state.loadRequestId !== requestId
        )
          return supersededLoad(docId, generation, requestId);
        if (!wasReady)
          commit(failDocumentLoad(state, { docId, requestId, error: toSessionError(error) }));
        else {
          const failure = toSessionError(error);
          let next = setSyncErrorState(state, failure);
          if (protectsLocalDraft(state)) next = markDraftRemoteFailure(next, docId, failure);
          commit(next);
        }
        throw error;
      }
      if (activeLoadAbort === controller) activeLoadAbort = null;
      if (
        disposed ||
        state.docId !== docId ||
        state.sessionGeneration !== generation ||
        state.loadRequestId !== requestId
      )
        return supersededLoad(docId, generation, requestId);
      if (reviewDocument === null || reviewDocument === undefined) {
        if (protectsLocalDraft(state)) {
          commit(
            markDraftRemoteFailure(
              state,
              docId,
              toSessionError(sessionError('DOCUMENT_NOT_FOUND', 'Document not found')),
            ),
          );
          return null;
        }
        markDeleted(docId);
        return null;
      }
      if (reviewDocument.id !== docId) {
        const error = sessionError(
          'INVALID_RESPONSE',
          'Document response belongs to another document',
        );
        if (!wasReady)
          commit(failDocumentLoad(state, { docId, requestId, error: toSessionError(error) }));
        throw error;
      }
      const next = acceptDocumentSnapshot(state, { docId, requestId, document: reviewDocument });
      if (next === state) return null;
      commit(next);
      return reviewDocument;
    })();
    latestLoad = { requestId, promise };
    return promise;
  }

  async function supersededLoad(
    docId: string,
    generation: number,
    requestId: number,
  ): Promise<ReviewDocument | null> {
    if (
      disposed ||
      state.docId !== docId ||
      state.sessionGeneration !== generation ||
      state.loadRequestId === requestId
    )
      return null;
    const newer = latestLoad;
    if (newer && newer.requestId !== requestId) return newer.promise;
    return null;
  }

  /**
   * Refresh after a confirmed mutation. A failed refresh is a sync failure,
   * never a mutation failure: reload has already recorded syncError for the
   * still-current session, and the caller keeps its committed result.
   */
  async function refreshAfterMutation(owner: SessionOwner): Promise<void> {
    if (!ownsSession(owner)) return;
    try {
      await reload(owner.docId);
    } catch {
      // reload records syncError for the current session; leave callers intact.
    }
  }

  async function openDocument(docId: string | null): Promise<void> {
    if (disposed) return;
    const next = openDocumentState(state, docId);
    if (next === state) return;
    abortActiveLoad();
    latestLoad = null;
    resetInFlight();
    commit(next);
    if (docId === null) return;
    await reload(docId);
  }

  function startEditing(): boolean {
    if (disposed) return false;
    const draftId = nextDraftId;
    const next = startEditingState(state, draftId);
    if (next === state) return false;
    nextDraftId += 1;
    clearAutosaveTimer();
    commit(next);
    return true;
  }

  function updateDraft(content: string): void {
    if (disposed) return;
    const next = updateDraftState(state, content);
    if (next === state) return;
    commit(next);
    scheduleAutosave();
  }

  async function runSaveLoop(draftId: number, loop: DraftSaveLoop): Promise<boolean> {
    while (true) {
      if (disposed) return false;
      if (state.draft.status !== 'open' || state.draft.id !== draftId) return false;
      const draft = state.draft;
      if (draft.inputPending) return false;
      if (draft.content === draft.baseContent) return true;
      const docId = state.docId;
      if (docId === null) return false;
      const owner: SessionOwner = { docId, generation: state.sessionGeneration };
      const content = draft.content;
      const saveKey = `save:${docId}`;
      const claim = claimIntent(
        saveKey,
        docId,
        `${docId}|${draft.baseVersion}|${content}`,
        draftIntentOwner(draftId),
      );
      const operationId = claim.operationId;
      commit(beginDraftSave(state, { draftId, content, operationId }));
      let result: ReviewApiResultMap['updateDocument'];
      try {
        result = await review.request('updateDocument', {
          docId,
          baseVersion: draft.baseVersion,
          content,
          operationId,
        });
      } catch (error) {
        const keep = keepsIntentAfterFailure(error);
        if (!keep) rejectIntent(claim);
        const stillSameDraft =
          ownsSession(owner) && state.draft.status === 'open' && state.draft.id === draftId;
        if (!stillSameDraft) return false;
        commit(
          finishDraftSaveFailure(state, {
            draftId,
            error: toSessionError(error),
            showError: loop.showError,
            operationId: state.draft.content === content && keep ? operationId : null,
          }),
        );
        throw error;
      }
      if (!ownsSession(owner) || state.draft.status !== 'open' || state.draft.id !== draftId) {
        // The request may have committed, so its idempotency record is settled
        // only for this exact owner; a newer claim keeps its own identity.
        releaseIntent(claim);
        return false;
      }
      releaseIntent(claim);
      const version = Number.isSafeInteger(result?.version) ? result.version : undefined;
      const documentContent = typeof result?.content === 'string' ? result.content : content;
      const revision = Number.isSafeInteger(result?.revision) ? result.revision : undefined;
      commit(
        finishDraftSaveSuccess(state, {
          draftId,
          content,
          version,
          documentContent,
          revision,
        }),
      );
      void refreshAfterMutation(owner);
      if (state.draft.status !== 'open' || state.draft.content === state.draft.baseContent)
        return true;
    }
  }

  function saveDraft(saveOptions: { showError?: boolean } = {}): Promise<boolean> {
    if (disposed) return Promise.reject(sessionError('SESSION_DISPOSED', 'Session is disposed'));
    if (state.draft.status !== 'open')
      return Promise.reject(
        sessionError('EDIT_REQUIRES_UNANNOTATED_DOCUMENT', 'Editing is not active'),
      );
    const draftId = state.draft.id;
    if (activeSave && activeSave.draftId === draftId) {
      if (saveOptions.showError) activeSave.showError = true;
      return activeSave.promise;
    }
    clearAutosaveTimer();
    const loop: DraftSaveLoop = {
      draftId,
      showError: Boolean(saveOptions.showError),
      promise: Promise.resolve(false),
    };
    const promise = runSaveLoop(draftId, loop).finally(() => {
      if (activeSave === loop) activeSave = null;
    });
    loop.promise = promise;
    activeSave = loop;
    return promise;
  }

  async function flushEditor(
    snapshot: () => string | null | Promise<string | null>,
    options: { showError?: boolean } = {},
  ): Promise<boolean> {
    const owner = currentOwner();
    if (!owner || state.draft.status !== 'open') return false;
    const draftOwner = { ...owner, draftId: state.draft.id };
    // Re-read after each acknowledgement, including a joined autosave.
    while (ownsDraft(draftOwner)) {
      // Let ProseMirror consume DOM mutations queued by this input event.
      await Promise.resolve();
      if (!ownsDraft(draftOwner)) return false;
      const latest = await snapshot();
      if (!ownsDraft(draftOwner)) return false;
      if (latest === null) return false;
      updateDraft(latest);
      // Cancelling composition or undoing to the base needs no remote write.
      if (!selectEditDirty(state)) return true;
      if (state.draft.remote || state.draft.remoteFailure) return false;
      if (!(await saveDraft(options))) return false;
    }
    return false;
  }

  async function switchToReview(snapshot?: () => string | null): Promise<boolean> {
    const owner = currentOwner();
    if (!owner) return false;
    let draftOwner: DraftOwner | null = null;
    if (state.draft.status === 'open') {
      draftOwner = { ...owner, draftId: state.draft.id };
      try {
        const saved = snapshot
          ? await flushEditor(snapshot, { showError: true })
          : await saveDraft({ showError: true });
        if (!saved || !ownsDraft(draftOwner) || selectEditDirty(state)) return false;
      } catch {
        return false;
      }
    }
    if (!ownsSession(owner)) return false;
    clearAutosaveTimer();
    if (state.draft.status === 'open') {
      if (!draftOwner || !ownsDraft(draftOwner)) return false;
      commit(closeDraftState(state));
    }
    try {
      await reload(owner.docId);
    } catch {
      // A failed refresh is recorded as syncError; it cannot undo the switch.
    }
    return ownsSession(owner);
  }

  async function discardEditDraftAndReload(): Promise<boolean> {
    const owner = currentOwner();
    if (!owner) return false;
    const draftOwner = currentDraftOwner(owner);
    if (!draftOwner) return false;
    clearAutosaveTimer();
    let latest: ReviewDocument | null;
    try {
      latest = await reload(owner.docId);
    } catch {
      return false;
    }
    if (ownsDraft(draftOwner) && latest === null) {
      // The user explicitly confirmed discarding; there is no latest version
      // to load, so close the draft and let the deleted-document state stand.
      commit(clearLastErrorState(closeDraftState(state)));
      markDeleted(owner.docId);
      return true;
    }
    if (!ownsDraft(draftOwner) || latest === null || latest.id !== owner.docId) return false;
    const draftId = nextDraftId;
    const next = resetDraftFromDocument(state, draftId, latest);
    if (next === state) return false;
    nextDraftId += 1;
    commit(next);
    return true;
  }

  function discardEditDraft(): boolean {
    if (disposed) return false;
    const owner = currentOwner();
    if (!owner || !currentDraftOwner(owner)) return false;
    clearAutosaveTimer();
    commit(clearLastErrorState(closeDraftState(state)));
    return true;
  }

  function keepEditDraft(): void {
    if (disposed) return;
    commit(keepDraftOverRemote(state));
  }

  function dismissEditSaveError(): void {
    if (disposed) return;
    commit(clearDraftSaveError(state));
  }

  function settleSavedState(): void {
    if (disposed) return;
    commit(settleSavedStateTransition(state));
  }

  function decide(suggestionId: string, decision: 'accept' | 'reject'): Promise<unknown | null> {
    const owner = currentOwner();
    if (!owner) return Promise.resolve(null);
    const docId = owner.docId;
    const key = `decide:${suggestionId}`;
    const fingerprint = `${docId}|${suggestionId}|${decision}`;
    return runOperation(key, async (token) => {
      if (!ownsSession(owner)) return null;
      if (state.load.status !== 'ready' || state.load.document.id !== docId)
        throw sessionError('DOCUMENT_NOT_FOUND', 'Document is not loaded');
      const claim = claimIntent(key, docId, fingerprint, operationIntentOwner(token));
      const result = await review.request('decide', {
        docId,
        suggestionId,
        decision,
        operationId: claim.operationId,
      });
      releaseIntent(claim);
      if (!ownsSession(owner)) return null;
      const snapshot = result.document;
      if (snapshot && snapshot.id === docId && Number.isSafeInteger(snapshot.revision)) {
        const next = acceptMutationSnapshot(state, snapshot);
        if (next !== state) commit(next);
        else await refreshAfterMutation(owner);
      } else {
        await refreshAfterMutation(owner);
      }
      if (!ownsSession(owner)) return null;
      return result;
    });
  }

  function addComment(input: {
    quote: string;
    body: string;
    anchor: { from: number; to: number; version: number };
  }): Promise<ReviewCommentResult | null> {
    const owner = currentOwner();
    if (!owner) return Promise.resolve(null);
    const docId = owner.docId;
    const key = 'comment.create';
    const fingerprint = JSON.stringify([
      docId,
      input.quote,
      input.body,
      input.anchor.from,
      input.anchor.to,
      input.anchor.version,
    ]);
    return runOperation(key, async (token) => {
      if (!ownsSession(owner)) return null;
      if (state.load.status !== 'ready' || state.load.document.id !== docId)
        throw sessionError('DOCUMENT_NOT_FOUND', 'Document is not loaded');
      const claim = claimIntent(key, docId, fingerprint, operationIntentOwner(token));
      const created = await review.request('createComment', {
        docId,
        quote: input.quote,
        body: input.body,
        anchor: { from: input.anchor.from, to: input.anchor.to, version: input.anchor.version },
        operationId: claim.operationId,
      });
      releaseIntent(claim);
      if (!ownsSession(owner)) return null;
      await refreshAfterMutation(owner);
      if (!ownsSession(owner)) return null;
      return created;
    });
  }

  function deleteComment(commentId: string): Promise<boolean> {
    const owner = currentOwner();
    if (!owner) return Promise.resolve(false);
    const docId = owner.docId;
    const key = `comment.delete:${commentId}`;
    const fingerprint = `${docId}|${commentId}`;
    return runOperation(key, async (token) => {
      if (!ownsSession(owner)) return false;
      if (state.load.status !== 'ready' || state.load.document.id !== docId)
        throw sessionError('DOCUMENT_NOT_FOUND', 'Document is not loaded');
      const claim = claimIntent(key, docId, fingerprint, operationIntentOwner(token));
      await review.request('deleteComment', {
        docId,
        commentId,
        operationId: claim.operationId,
      });
      releaseIntent(claim);
      if (!ownsSession(owner)) return false;
      await refreshAfterMutation(owner);
      if (!ownsSession(owner)) return false;
      return true;
    }).then((result) => result === true);
  }

  function sendComments(requestedMode?: SendMode): Promise<unknown | null> {
    const key = 'send';
    const existing = inFlight.get(key);
    if (existing) return existing.promise as Promise<unknown | null>;
    return runOperation(key, async (token) => {
      const env = options.getEnvironment();
      const owner = currentOwner();
      if (!owner) throw sessionError('DOCUMENT_NOT_FOUND', 'Document is not loaded');
      const docId = owner.docId;
      if (state.load.status !== 'ready' || state.load.document.id !== docId)
        throw sessionError('DOCUMENT_NOT_FOUND', 'Document is not loaded');
      const loadedDocument = state.load.document;
      const ids = loadedDocument.comments
        .filter((item) => ['pending', 'failed', 'unknown'].includes(item.status))
        .map((item) => item.id);
      const initialStatuses = new Map(
        ids.map((id) => [id, loadedDocument.comments.find((item) => item.id === id)?.status]),
      );
      if (ids.length === 0)
        throw sessionError('COMMENT_NOT_SENDABLE', 'No pending comments to send');
      const target = env.conversation;
      const canSend = env.canSend && typeof target?.send === 'function';
      const canCreate = env.canCreate && typeof target?.send === 'function';
      const canCopy = env.canCopy && typeof env.clipboard?.writeText === 'function';
      const mode =
        requestedMode ??
        (env.sessionId && canSend
          ? 'current'
          : canCreate
            ? 'new'
            : canCopy
              ? 'copy'
              : 'unavailable');
      if (mode === 'copy') {
        if (
          !canCopy ||
          typeof env.clipboard?.writeText !== 'function' ||
          typeof env.formatCopyPrompt !== 'function'
        )
          throw sessionError('CLIPBOARD_UNAVAILABLE', 'Clipboard write is unavailable');
        const text = env.formatCopyPrompt(docId, ids);
        await env.clipboard.writeText(text);
        return ownsSession(owner) ? { copied: true } : null;
      }
      if (mode !== 'current' && mode !== 'new')
        throw sessionError('SESSION_UNAVAILABLE', 'Conversation send is unavailable');
      if (!canSend) throw sessionError('SESSION_UNAVAILABLE', 'Conversation send is unavailable');
      if (mode === 'current' && !env.sessionId)
        throw sessionError('SESSION_UNAVAILABLE', 'No conversation is selected');
      if (mode === 'new' && !canCreate)
        throw sessionError('SESSION_UNAVAILABLE', 'Creating a conversation is unavailable');
      if (!target || typeof target.send !== 'function')
        throw sessionError('SESSION_UNAVAILABLE', 'Conversation send is unavailable');
      const targetSessionId = mode === 'current' ? env.sessionId : undefined;
      const claim = claimIntent(
        key,
        docId,
        JSON.stringify([docId, mode, env.sessionId ?? null, ids]),
        operationIntentOwner(token),
      );
      let result: Awaited<ReturnType<NonNullable<ConversationBridge['send']>>> | undefined;
      let failed = false;
      let failure: unknown;
      try {
        result = await target.send({
          intent: 'process-comments',
          documentId: docId,
          commentIds: ids,
          ...(targetSessionId
            ? { conversationId: targetSessionId }
            : {
                createConversation: true,
                ...(env.sessionId ? { excludeConversationId: env.sessionId } : {}),
              }),
          requestId: claim.operationId,
        });
      } catch (error) {
        failed = true;
        failure = error;
      }
      if (failed) {
        if (ownsSession(owner)) await refreshAfterMutation(owner);
        const current = state.load.status === 'ready' ? state.load.document : null;
        if (ownsSession(owner) && current) {
          const confirmed = ids.every((id) => {
            const status = current.comments.find((item) => item.id === id)?.status;
            if (status === undefined) return true;
            return (
              status !== 'pending' && status !== 'failed' && status !== initialStatuses.get(id)
            );
          });
          if (confirmed) {
            // The reload reached a server-recorded delivery outcome (sent,
            // sending, or confirmed unknown). The transport failure is settled.
            releaseIntent(claim);
            return null;
          }
        }
        throw failure;
      }
      releaseIntent(claim);
      if (!ownsSession(owner)) return null;
      await refreshAfterMutation(owner);
      if (!ownsSession(owner)) return null;
      if (
        !targetSessionId &&
        result?.createdConversation &&
        result.conversationId &&
        typeof target.open === 'function'
      ) {
        void Promise.resolve(target.open(result.conversationId)).catch((error: unknown) => {
          if (ownsSession(owner)) commit(setSessionErrorState(state, toSessionError(error)));
        });
      }
      return result;
    });
  }

  function dismissError(): void {
    if (disposed) return;
    commit(dismissSessionErrorState(state));
  }

  function subscribe(listener: () => void): () => void {
    if (disposed) return () => {};
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }

  function getSnapshot(): DocumentSessionSnapshot {
    return state;
  }

  function handleChangeEvent(event: ReviewChangeEvent): Promise<void> | undefined {
    return changeSync?.deliver(event);
  }

  const changeSync = options.enableChangeSync
    ? createDocumentChangeSync({
        request: ((method, args) => review.request(method, args)) as ChangeSyncRequest,
        subscribe:
          typeof review.subscribeChanges === 'function'
            ? (listener, onStatus) => review.subscribeChanges!(listener, onStatus)
            : undefined,
        getTarget: () => ({
          docId: state.docId,
          revision: selectRevision(state),
          reload: (id) => reload(id),
        }),
        onListRefresh: options.onListRefresh
          ? async (snapshot) => {
              const rows = await options.onListRefresh?.(snapshot);
              return rows ?? undefined;
            }
          : undefined,
        onDeleted: (docId) => markDeleted(docId),
        onFailure: options.onFailure,
        ...(options.changeSync?.debounceMs === undefined
          ? {}
          : { debounceMs: options.changeSync.debounceMs }),
        ...(options.changeSync?.delayMs === undefined
          ? {}
          : { delayMs: options.changeSync.delayMs }),
        ...(options.changeSync?.maxDelayMs === undefined
          ? {}
          : { maxDelayMs: options.changeSync.maxDelayMs }),
        ...(options.changeSync?.isHidden === undefined
          ? {}
          : { isHidden: options.changeSync.isHidden }),
        ...(options.changeSync?.receiveWhileHidden === undefined
          ? {}
          : { receiveWhileHidden: options.changeSync.receiveWhileHidden }),
        ...(options.changeSync?.timers === undefined ? {} : { timers: options.changeSync.timers }),
      })
    : null;
  if (changeSync) changeSync.start();

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    clearAutosaveTimer();
    abortActiveLoad();
    latestLoad = null;
    changeSync?.stop();
    resetInFlight();
    intents.clear();
    listeners.clear();
  }

  return {
    getSnapshot,
    subscribe,
    openDocument,
    reload,
    startEditing,
    inputPending() {
      clearAutosaveTimer();
      commit(markInputPending(state));
    },
    flushEditor,
    updateDraft,
    saveDraft,
    switchToReview,
    discardEditDraftAndReload,
    discardEditDraft,
    keepEditDraft,
    dismissEditSaveError,
    settleSavedState,
    decide,
    addComment,
    deleteComment,
    sendComments,
    dismissError,
    handleChangeEvent,
    dispose,
  };
}
