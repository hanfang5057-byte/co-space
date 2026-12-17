import { useCommentSending } from './use-comment-sending.ts';
import { useDocumentEditing } from './use-document-editing.ts';
import { useDocumentSession } from './use-document-session.ts';
import { useEffect, useMemo, useRef, useState } from 'react';
import { errorText, defaultT } from './locale.ts';
import { capturePreviewSelection, scrollToSourceOffset } from './markdown-dom.ts';
import { rememberDocumentTitle } from './document-titles.ts';
import type { ReviewComment } from '@cospace/adapter-contract';
import type { ReviewSendAdapter } from './use-comment-sending.ts';
import type { SpaceApi } from './space-adapter.ts';
import { statusKeys } from './review-comments.ts';
import { createId as requestId } from '@cospace/id';

/**
 * Load and drive one document's review state.
 *
 * One controller serves the Space page and the right Sidebar tab: both read the
 * same authoritative document, decide suggestions, save comments and request
 * comment processing. The controller owns no layout; the surface
 * decides where the paper, comment rail and review panel sit.
 * @param {(method: string, args?: object) => Promise<unknown>} api - plugin HTTP client.
 * @param {string | null} docId - document to review, or null for no selection.
 * @param {string | null} sessionId - conversation that receives sent comments.
 * @param {(key: string, vars?: object) => string} t - bound translator.
 * @param {{mode?: 'copy', canCreate?: boolean, openSession?: (sessionId: string) => void} | null} sendTarget - optional comment processing action mode.
 * @returns {object} review state and the actions that change it.
 */
export function useSpaceReview(
  api: SpaceApi,
  docId: string | null,
  sessionId: string | null,
  t: typeof defaultT = defaultT,
  adapter: ReviewSendAdapter | null = null,
  autoEditDocId: string | null = null,
) {
  const [active, setActive] = useState<string | null>(null);
  const [activeComment, setActiveComment] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [selection, setSelection] = useState<ReturnType<typeof capturePreviewSelection> | null>(
    null,
  );
  const [zoom, setZoom] = useState(1);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState('');
  // Failures are reported through the shared alert dialog; `message` keeps
  // only non-blocking notices such as "prompt copied".
  const [error, setError] = useState('');
  const surface = useRef<HTMLDivElement | null>(null),
    cardRefs = useRef(new Map<string, HTMLElement>()),
    commentRefs = useRef(new Map<string, HTMLElement>()),
    modeScrollPositions = useRef<Array<{ element: HTMLElement; top: number; left: number }> | null>(
      null,
    );
  const busyRef = useRef(false);
  const currentDocIdRef = useRef(docId);
  currentDocIdRef.current = docId;
  // `reload` reconciles the edit session through a ref so the session and the
  // editing hook can depend on each other without a circular hook call.
  const editingRef = useRef<ReturnType<typeof useDocumentEditing> | null>(null);
  // Async callbacks may outlive a render; read the active locale at completion time.
  const translateNow = useRef(t);
  translateNow.current = t;
  const call = api;
  useEffect(() => {
    setZoom(1);
  }, [docId]);
  const session = useDocumentSession({
    docId,
    readDocument: (input) => call('readDocument', input),
    onLoaded: (id, next) => editingRef.current?.onDocumentLoaded(id, next),
    onContentChanged: () => setSelection(null),
    rememberTitle: (id, title) => rememberDocumentTitle(id, title, api),
  });
  const { doc, setDoc, comments, reload, revisionRef, reset, publish } = session;
  useEffect(() => {
    editingRef.current?.resetForDocument();
    revisionRef.current = null;
    if (!docId) {
      reset(true);
      setActive(null);
      setActiveComment(null);
      setSelection(null);
      setDraft('');
      setMessage('');
      setError('');
      return;
    }
    reset();
    setMessage('');
    setError('');
    reload(docId).catch((e) => setError(errorText(e, translateNow.current)));
  }, [docId, reload, reset, revisionRef]);
  useEffect(() => {
    busyRef.current = busy;
  }, [busy]);
  // Suggestion ids follow submission order; review cards follow document order.
  const suggestions = useMemo(
    () => [...(doc?.suggestions || [])].sort((left, right) => (left.from ?? 0) - (right.from ?? 0)),
    [doc],
  );
  const statusText = (item: ReviewComment) =>
    statusKeys[item.status] ? t(statusKeys[item.status]) : item.status;
  const chooseCard = (id: string) => {
    setActiveComment(null);
    setActive(id);
    const item = doc?.suggestions?.find((suggestion) => suggestion.id === id);
    if (!item || !scrollToSourceOffset(surface.current, item.from, doc?.content || ''))
      setMessage(t('suggestion.unavailable'));
  };
  const perform = async <T>(
    fn: () => Promise<T>,
    { inline = false, silent = false }: { inline?: boolean; silent?: boolean } = {},
  ) => {
    setBusy(true);
    if (inline) setMessage('');
    else if (!silent) setError('');
    try {
      return await fn();
    } catch (e) {
      const text = errorText(e, translateNow.current);
      if (inline) setMessage(text);
      else if (!silent) setError(text);
      return null;
    } finally {
      setBusy(false);
    }
  };
  const captureModeScroll = () => {
    const positions = [];
    for (
      let element: HTMLElement | null = surface.current;
      element && element !== document.documentElement;
      element = element.parentElement
    ) {
      const overflowY = getComputedStyle(element).overflowY;
      if (
        (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
        element.scrollHeight > element.clientHeight
      ) {
        positions.push({ element, top: element.scrollTop, left: element.scrollLeft });
      }
    }
    modeScrollPositions.current = positions.length ? positions : null;
  };
  const editingApi = useDocumentEditing({
    docId,
    doc,
    comments,
    suggestions,
    autoEditDocId,
    t,
    updateDocument: (input) => call('updateDocument', input),
    reload,
    requestId,
    perform,
    captureModeScroll,
    setSelection,
    setMessage,
    setError,
    formatError: (error: unknown) => errorText(error, translateNow.current),
  });
  editingRef.current = editingApi;
  const {
    canEdit,
    editing,
    editSaveError,
    editDirty,
    remoteVersion,
    keepEditDraft,
    editSaveState,
    editInitialContent,
    dismissEditSaveError,
    discardEditDraftAndReload,
    editorRef,
    startEditing,
    switchToReview,
    markEditDirty,
    persistEdit,
  } = editingApi;
  const decide = (suggestionId: string, decision: 'accept' | 'reject') =>
    perform(async () => {
      if (!docId) return null;
      const result = await call('decide', {
        docId,
        suggestionId,
        decision,
        operationId: requestId(),
      });
      if (currentDocIdRef.current !== docId) return result;
      const next = result?.document;
      if (next?.id === docId && Number.isInteger(next.revision)) {
        publish(next);
      } else {
        // Older hosts may not yet return a snapshot.
        if (docId) await reload(docId);
      }
      return result;
    });
  const addComment = () =>
    perform(
      async () => {
        if (!docId) throw Error(t('comment.required'));
        if (!selection || !draft.trim()) throw Error(t('comment.required'));
        const created = await call('createComment', {
          docId,
          quote: selection.quote,
          body: draft.trim(),
          anchor: { from: selection.from, to: selection.to, version: selection.version },
          operationId: requestId(),
        });
        setDraft('');
        await reload(docId);
        setActiveComment(created.id);
        return created;
      },
      { inline: true },
    );
  const { send, canCopy, canSend, canCreate } = useCommentSending({
    docId,
    sessionId,
    comments,
    adapter,
    perform,
    reload,
    requestId,
    t,
    setActiveComment,
    setMessage,
    setError,
    formatError: (error: unknown) => errorText(error, translateNow.current),
  });
  const deleteComment = (id: string) =>
    perform(async () => {
      if (!docId)
        throw Object.assign(new Error(t('comment.required')), { code: 'DOCUMENT_NOT_FOUND' });
      await call('deleteComment', { docId, commentId: id, operationId: requestId() });
      setActiveComment(null);
      await reload(docId);
    });
  return {
    doc,
    setDoc,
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
    setError,
    dismissError: () => setError(''),
    surface,
    cardRefs,
    commentRefs,
    modeScrollPositions,
    reload,
    revisionRef,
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
    autoFocus: doc?.id === autoEditDocId,
    editSaveError,
    editDirty,
    remoteVersion,
    keepEditDraft,
    editSaveState,
    editInitialContent,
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
