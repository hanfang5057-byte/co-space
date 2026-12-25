/**
 * React subscription bridge for the shared review session.
 *
 * Business state, async lifecycle and change-feed coordination live in
 * `document-session-controller.ts`. This hook only creates that controller for
 * one mounted surface, subscribes with `useSyncExternalStore`, keeps purely
 * visual state (selection, zoom, dialogs, DOM refs), and turns controller
 * snapshots and actions into the object the shared components render.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { ReviewDocument } from '@cospace/adapter-contract';
import { supportsCapability } from '../../adapter-contract/src/index.ts';
import { browserDiagnostic } from '../../diagnostics/src/browser.ts';
import { safeErrorCode, safeFaultDomain, safeOperation } from '../../diagnostics/src/index.ts';
import { errorText, defaultT } from './locale.ts';
import type { Translator } from './locale.ts';
import { captureModeScroll } from './mode-scroll.ts';
import { capturePreviewSelection, scrollToSourceOffset } from './markdown-dom.ts';
import { rememberDocumentTitle } from './document-titles.ts';
import { commentRange, statusKeys } from './review-comments.ts';
import type { ChangeSyncFailure } from './document-change-sync.ts';
import {
  createDocumentSessionController,
  type DocumentSessionController,
  type DocumentSessionEnvironment,
  type SendMode,
} from './document-session-controller.ts';
import {
  createDocumentSessionState,
  selectBusy,
  selectCanEdit,
  selectComments,
  selectDocument,
  selectEditBlockers,
  selectEditDirty,
  selectEditSaveError,
  selectEditSaveState,
  selectEditing,
  selectEditingContent,
  selectError,
  selectRemoteContent,
  selectRemoteFailure,
  selectRemoteKept,
  selectRemoteVersion,
  selectSuggestions,
  selectSyncError,
  type DocumentSessionSnapshot,
} from './document-session-state.ts';
import type { ReviewSendAdapter, SpaceApi, SpaceReviewAdapter } from './space-adapter.ts';
import type { EditBlocker } from './document-session-state.ts';

const EMPTY_SESSION = createDocumentSessionState();
const failureReportWindowMs = 60_000;

export interface SpaceReviewOptions {
  /** Mount the shared Review API change feed for the active document. */
  changeSync?: boolean;
  receiveChangesWhileHidden?: boolean;
  onListRefresh?: () => Promise<Array<{ id: string; revision?: number }> | void> | void;
  onDocumentDeleted?: (docId: string) => void;
}

interface ControllerStore {
  controller: DocumentSessionController | null;
  snapshot: DocumentSessionSnapshot;
  subscribe(listener: () => void): () => void;
  getSnapshot(): DocumentSessionSnapshot;
  setController(controller: DocumentSessionController | null): void;
}

class SessionStore implements ControllerStore {
  controller: DocumentSessionController | null = null;
  snapshot: DocumentSessionSnapshot = EMPTY_SESSION;
  private readonly listeners = new Set<() => void>();
  private unsubscribe: (() => void) | null = null;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): DocumentSessionSnapshot => this.snapshot;

  setController(controller: DocumentSessionController | null): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.controller = controller;
    if (controller) {
      this.snapshot = controller.getSnapshot();
      this.unsubscribe = controller.subscribe(() => {
        if (this.controller !== controller) return;
        this.snapshot = controller.getSnapshot();
        for (const listener of [...this.listeners]) listener();
      });
    } else {
      this.snapshot = EMPTY_SESSION;
    }
    for (const listener of [...this.listeners]) listener();
  }
}

function makeEnvironment(
  adapter: ReviewSendAdapter | null,
  sessionId: string | null,
  t: Translator,
): DocumentSessionEnvironment {
  const conversation = adapter?.conversation ?? null;
  const clipboard = adapter?.clipboard;
  const canSend = supportsCapability(adapter?.capabilities, 'conversation.send');
  const canCreate =
    supportsCapability(adapter?.capabilities, 'conversation.create') &&
    conversation?.canCreate === true;
  const canCopy =
    supportsCapability(adapter?.capabilities, 'clipboard.write') &&
    typeof clipboard?.writeText === 'function';
  return {
    sessionId,
    canCopy,
    canSend,
    canCreate,
    conversation,
    clipboard,
    formatCopyPrompt: (docId, commentIds) =>
      t('send.commentProcessingPrompt', {
        documentReference: `space:${encodeURIComponent(docId)}`,
        commentIds: JSON.stringify(commentIds),
      }),
  };
}

function reportSyncFailure(reportedAt: Map<string, number>, failure: ChangeSyncFailure): void {
  const operation = safeOperation(failure.operation);
  const errorCode = safeErrorCode(failure.error);
  const key = `${operation}:${errorCode}`;
  const now = Date.now();
  const previous = reportedAt.get(key);
  if (previous !== undefined && now - previous < failureReportWindowMs) return;
  reportedAt.set(key, now);
  browserDiagnostic('sync.failure', {
    level: 'warn',
    operation,
    outcome: 'failure',
    errorCode,
    faultDomain: safeFaultDomain(failure.error),
  });
}

interface CurrentOptions {
  api: SpaceApi;
  sessionId: string | null;
  t: Translator;
  adapter: SpaceReviewAdapter | null;
  autoEditDocId: string | null;
  options: SpaceReviewOptions;
}

/**
 * Load and drive one document's review state through the shared controller.
 *
 * The page and every right-Sidebar tab use this same bridge, so they share the
 * controller, client session state and change-feed behaviour. Pure UI state
 * (selection, zoom, dialogs, DOM refs, transient notices) stays in React.
 */
export function useSpaceReview(
  api: SpaceApi,
  docId: string | null,
  sessionId: string | null,
  t: Translator = defaultT,
  adapter: SpaceReviewAdapter | null = null,
  autoEditDocId: string | null = null,
  options: SpaceReviewOptions = {},
) {
  const [store] = useState(() => new SessionStore());
  const latest = useRef<CurrentOptions>({
    api,
    sessionId,
    t,
    adapter,
    autoEditDocId,
    options,
  });
  latest.current = { api, sessionId, t, adapter, autoEditDocId, options };
  const docIdRef = useRef(docId);
  docIdRef.current = docId;

  const [active, setActive] = useState<string | null>(null);
  const [activeComment, setActiveComment] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [selection, setSelection] = useState<ReturnType<typeof capturePreviewSelection> | null>(
    null,
  );
  const [zoom, setZoom] = useState(1);
  const [message, setMessage] = useState('');
  const surface = useRef<HTMLDivElement | null>(null);
  const cardRefs = useRef(new Map<string, HTMLElement>());
  const commentRefs = useRef(new Map<string, HTMLElement>());
  const modeScrollPositions = useRef<ReturnType<typeof captureModeScroll>>(null);
  const editorRef = useRef<{
    getMarkdown(): string;
    snapshot?(): string | null;
    waitForPending?(): Promise<void>;
    focus?(): void;
  } | null>(null);
  const autoEditedRef = useRef(new Set<string>());

  useEffect(() => {
    const reportedAt = new Map<string, number>();
    const controller = createDocumentSessionController({
      review: {
        request: (method, args, requestOptions) => latest.current.api(method, args, requestOptions),
        subscribeChanges: (listener, onStatus) => {
          const current = latest.current.adapter;
          if (!current || !supportsCapability(current.capabilities, 'documents.changes.subscribe'))
            return () => {};
          const subscribe = current.reviewApi?.subscribeChanges;
          if (typeof subscribe !== 'function') return () => {};
          return subscribe.call(current.reviewApi, listener, onStatus);
        },
      },
      getEnvironment: () =>
        makeEnvironment(latest.current.adapter, latest.current.sessionId, latest.current.t),
      enableChangeSync: Boolean(latest.current.options.changeSync),
      changeSync: {
        receiveWhileHidden:
          latest.current.options.receiveChangesWhileHidden ??
          latest.current.adapter?.receiveChangesWhileHidden ??
          false,
      },
      onListRefresh: () => latest.current.options.onListRefresh?.(),
      onDocumentDeleted: (id) => latest.current.options.onDocumentDeleted?.(id),
      onFailure: (failure) => reportSyncFailure(reportedAt, failure),
    });
    // Capture just before React receives a committed mode change, including
    // the return trip after an async save. Failed saves keep the same mode.
    let previous = controller.getSnapshot();
    const stopTracking = controller.subscribe(() => {
      const next = controller.getSnapshot();
      if (previous.docId !== next.docId || previous.sessionGeneration !== next.sessionGeneration)
        modeScrollPositions.current = null;
      else if (selectEditing(previous) !== selectEditing(next))
        modeScrollPositions.current = captureModeScroll(surface.current);
      previous = next;
    });
    store.setController(controller);
    return () => {
      stopTracking();
      store.setController(null);
      controller.dispose();
    };
  }, [store]);

  useEffect(() => {
    const controller = store.controller;
    if (!controller) return;
    void controller.openDocument(docId).catch(() => {});
  }, [store, docId]);

  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
  // A document switch renders once before the effect opens the new session.
  // Never show the previous document's snapshot under the new document id.
  const view = snapshot.docId === docId ? snapshot : EMPTY_SESSION;

  useEffect(() => {
    setActive(null);
    setActiveComment(null);
    setSelection(null);
    setDraft('');
    setMessage('');
    setZoom(1);
  }, [docId]);

  useEffect(() => {
    if (autoEditDocId === null) return;
    if (!docId || docId !== autoEditDocId) return;
    if (autoEditedRef.current.has(autoEditDocId)) return;
    const controller = store.controller;
    if (!controller) return;
    if (controller.startEditing()) {
      autoEditedRef.current.add(autoEditDocId);
      setMessage('');
      setSelection(null);
    }
  }, [autoEditDocId, docId, view, store]);

  const doc = selectDocument(view);
  const comments = selectComments(view);
  const suggestions = useMemo(() => selectSuggestions(view), [view]);
  const busy = selectBusy(view);
  const canEdit = selectCanEdit(view);
  const editing = selectEditing(view);
  const editDirty = selectEditDirty(view);
  const editSaveState = selectEditSaveState(view);
  const editSaveErrorState = selectEditSaveError(view);
  const editSaveError = editSaveErrorState
    ? errorText(editSaveErrorState.cause, latest.current.t)
    : '';
  const editBlockers = selectEditBlockers(view);
  const remoteVersion = selectRemoteVersion(view);
  const remoteContent = selectRemoteContent(view);
  const remoteKept = selectRemoteKept(view);
  const remoteFailure = selectRemoteFailure(view);
  const editInitialContent = selectEditingContent(view);
  const sessionError = selectError(view);
  const error = sessionError ? errorText(sessionError.cause, latest.current.t) : '';
  const syncFailure = selectSyncError(view);
  const syncError = syncFailure ? `${t('error.syncFailed')} (${safeErrorCode(syncFailure)})` : '';
  const autoFocus = doc?.id === autoEditDocId;

  useEffect(() => {
    if (doc?.id && doc.title) rememberDocumentTitle(doc.id, doc.title, api);
  }, [api, doc?.id, doc?.title]);

  // The renderer clears a stale text selection when the loaded content moves.
  useEffect(() => {
    setSelection(null);
  }, [doc?.id, doc?.content, doc?.version]);

  // "Saved" is a transient acknowledgement; keep the business state on the
  // controller and only schedule the visual reset in React.
  useEffect(() => {
    if (editSaveState !== 'saved') return;
    const timer = setTimeout(() => store.controller?.settleSavedState(), 2200);
    return () => clearTimeout(timer);
  }, [editSaveState, store]);

  const reload = useCallback(
    async (id: string): Promise<ReviewDocument | null | undefined> => {
      const controller = store.controller;
      if (!controller) return null;
      if (id !== docIdRef.current) return null;
      return controller.reload(id);
    },
    [store],
  );

  // Suggestions ids follow submission order; review cards follow document order.
  const statusText = (item: (typeof comments)[number]) =>
    statusKeys[item.status] ? t(statusKeys[item.status]) : item.status;
  const chooseCard = (id: string) => {
    setActiveComment(null);
    setActive(id);
    const item = doc?.suggestions?.find((suggestion) => suggestion.id === id);
    if (!item || !scrollToSourceOffset(surface.current, item.from, doc?.content || ''))
      setMessage(t('suggestion.unavailable'));
  };
  const focusEditBlocker = (blocker: EditBlocker) => {
    const id = blocker.ids[0];
    if (!id || !doc) return;
    if (blocker.kind.endsWith('-suggestions')) {
      chooseCard(id);
      return;
    }
    setActive(null);
    setActiveComment(id);
    const comment = doc.comments.find((item) => item.id === id);
    const range = comment ? commentRange(comment) : null;
    if (!range || !scrollToSourceOffset(surface.current, range.from, doc.content))
      setMessage(t('comment.staleGroup'));
  };
  const decide = (suggestionId: string, decision: 'accept' | 'reject') => {
    const controller = store.controller;
    if (!controller) return Promise.resolve(null);
    return controller.decide(suggestionId, decision);
  };

  const addComment = async () => {
    if (!docId) {
      setMessage(t('comment.required'));
      return null;
    }
    if (!selection || !draft.trim()) {
      setMessage(t('comment.required'));
      return null;
    }
    const controller = store.controller;
    if (!controller) return null;
    const generation = controller.getSnapshot().sessionGeneration;
    const created = await controller.addComment({
      quote: selection.quote,
      body: draft.trim(),
      anchor: { from: selection.from, to: selection.to, version: selection.version },
    });
    if (docIdRef.current !== docId || controller.getSnapshot().sessionGeneration !== generation)
      return null;
    if (!created) {
      const failure = controller.getSnapshot().lastError;
      if (failure) setMessage(errorText(failure.cause, latest.current.t));
      return null;
    }
    setDraft('');
    setActiveComment(created.id);
    return created;
  };

  const deleteComment = async (id: string) => {
    const controller = store.controller;
    if (!controller) return false;
    const generation = controller.getSnapshot().sessionGeneration;
    const deleted = await controller.deleteComment(id);
    return deleted && controller.getSnapshot().sessionGeneration === generation;
  };

  const send = async (mode?: SendMode) => {
    const controller = store.controller;
    if (!controller) return null;
    const capturedDocId = docIdRef.current;
    const capturedGeneration = controller.getSnapshot().sessionGeneration;
    const result = await controller.sendComments(mode);
    if (
      docIdRef.current !== capturedDocId ||
      controller.getSnapshot().sessionGeneration !== capturedGeneration
    )
      return result;
    setActiveComment(null);
    if (
      result &&
      typeof result === 'object' &&
      'copied' in result &&
      (result as { copied?: unknown }).copied === true
    )
      setMessage(t('send.copied'));
    return result;
  };

  const startEditing = () => {
    const controller = store.controller;
    if (!controller || !controller.startEditing()) {
      setMessage(t('edit.unavailable'));
      return;
    }
    setMessage('');
    setSelection(null);
  };

  const activeController = store.controller;
  const editorKey =
    view.draft.status === 'open'
      ? [view.sessionGeneration, view.draft.id, view.draft.rebase].join('/')
      : null;
  const ownsEditor = () => {
    const live = store.controller?.getSnapshot();
    return (
      activeController === store.controller &&
      live?.docId === docId &&
      live?.draft.status === 'open' &&
      editorKey === [live.sessionGeneration, live.draft.id, live.draft.rebase].join('/')
    );
  };
  const onInputPending = () => {
    if (ownsEditor()) store.controller?.inputPending();
  };
  const hasUnsavedInput = () =>
    !!store.controller && selectEditDirty(store.controller.getSnapshot());
  const markEditDirty = (markdown?: string) => {
    const controller = store.controller;
    if (!controller) return;
    const value = typeof markdown === 'string' ? markdown : editorRef.current?.getMarkdown?.();
    if (ownsEditor() && typeof value === 'string') controller.updateDraft(value);
  };

  const captureEditor = () => {
    const editor = editorRef.current;
    return async () => {
      if (!editor || editor !== editorRef.current || !ownsEditor()) return null;
      await editor.waitForPending?.();
      if (editor !== editorRef.current || !ownsEditor()) return null;
      return editor.snapshot ? editor.snapshot() : editor.getMarkdown();
    };
  };
  const persistEdit = (options: { showError?: boolean } = {}) =>
    store.controller?.flushEditor(captureEditor(), options) ?? Promise.resolve(false);
  const switchToReview = () =>
    store.controller?.switchToReview(captureEditor()) ?? Promise.resolve(false);

  const discardEditDraftAndReload = () => {
    const controller = store.controller;
    if (!controller) return Promise.resolve(false);
    return controller.discardEditDraftAndReload();
  };

  const keepEditDraft = () => store.controller?.keepEditDraft();

  const discardEditDraft = () => store.controller?.discardEditDraft() ?? false;

  const dismissEditSaveError = () => {
    store.controller?.dismissEditSaveError();
    setMessage('');
  };

  const dismissError = () => {
    store.controller?.dismissError();
  };

  const sendTarget = adapter?.conversation || null;
  const canCopy =
    supportsCapability(adapter?.capabilities, 'clipboard.write') &&
    typeof adapter?.clipboard?.writeText === 'function';
  const canSend = supportsCapability(adapter?.capabilities, 'conversation.send');
  const canCreate =
    supportsCapability(adapter?.capabilities, 'conversation.create') &&
    sendTarget?.canCreate === true;

  return {
    doc,
    comments,
    active,
    setActive,
    activeComment,
    setActiveComment,
    draft,
    setDraft,
    selection,
    setSelection,
    zoom,
    setZoom,
    busy,
    message,
    setMessage,
    error,
    syncError,
    dismissError,
    surface,
    cardRefs,
    commentRefs,
    modeScrollPositions,
    reload,
    suggestions,
    statusText,
    chooseCard,
    decide,
    addComment,
    deleteComment,
    send,
    canCopy,
    canSend,
    canCreate,
    canEdit,
    editing,
    autoFocus,
    editSaveError,
    editDirty,
    editBlockers,
    focusEditBlocker,
    remoteVersion,
    remoteContent,
    remoteKept,
    remoteFailure,
    keepEditDraft,
    discardEditDraft,
    editSaveState,
    editInitialContent,
    editorKey,
    onInputPending,
    hasUnsavedInput,
    dismissEditSaveError,
    discardEditDraftAndReload,
    editorRef,
    startEditing,
    switchToReview,
    markEditDirty,
    persistEdit,
  };
}

export type ReviewController = ReturnType<typeof useSpaceReview>;
