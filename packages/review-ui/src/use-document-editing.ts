/**
 * The document edit session behind the review surfaces.
 *
 * One session per document owns the draft, its revision and the one save loop.
 * External updates reconcile against that session: a clean session adopts the
 * remote content, a dirty one keeps the draft and reports `remoteVersion` so the
 * banner can offer "keep mine" or "use theirs". This lived inline in
 * `useSpaceReview`; the hook now owns it so the component can stay a composition.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReviewComment, ReviewDocument } from '@cospace/adapter-contract';
import type { Suggestion } from '@cospace/review-core';

type Translator = (key: string, vars?: Record<string, string | number>) => string;
type Perform = <T>(
  fn: () => Promise<T>,
  options?: { inline?: boolean; silent?: boolean },
) => Promise<T | null>;

interface EditSession {
  docId: string;
  baseVersion: number;
  baseContent: string;
  revision: number;
  dirty: boolean;
  saving: Promise<unknown> | null;
  savingContent?: string | null;
  remoteVersion?: number | null;
  dismissedRemoteVersion?: number | null;
}

/** One write of the editor draft; the hook only needs the new version. */
export interface UpdateDocumentInput {
  docId: string;
  baseVersion: number;
  content: string;
  operationId: string;
}

export interface DocumentEditingOptions {
  docId: string | null;
  doc: ReviewDocument | null;
  comments: ReviewComment[];
  suggestions: Suggestion[];
  /** Document that opens directly in edit mode once. */
  autoEditDocId: string | null;
  t: Translator;
  updateDocument: (input: UpdateDocumentInput) => Promise<{ version?: number }>;
  reload: (docId: string) => Promise<ReviewDocument | null | undefined>;
  requestId: () => string;
  perform: Perform;
  captureModeScroll: () => void;
  setSelection: (value: null) => void;
  setMessage: (text: string) => void;
  setError: (text: string) => void;
  formatError: (error: unknown) => string;
}

const same = (left: unknown, right: unknown) => left === right;

export function useDocumentEditing(options: DocumentEditingOptions) {
  const { docId, doc, comments, suggestions, autoEditDocId, t } = options;
  const { updateDocument, reload, requestId, perform } = options;
  const { captureModeScroll, setSelection, setMessage, setError, formatError } = options;
  const [editing, setEditing] = useState(false);
  const [editSaveError, setEditSaveError] = useState('');
  const [editDirty, setEditDirty] = useState(false);
  const [remoteVersion, setRemoteVersion] = useState<number | null>(null);
  const [editRevision, setEditRevision] = useState(0);
  const [editInitialContent, setEditInitialContent] = useState<string | null>(null);
  const [editSaveState, setEditSaveState] = useState<
    'idle' | 'saving' | 'saved' | 'unsaved' | 'error'
  >('idle');
  const editorRef = useRef<{ getMarkdown(): string; focus?(): void } | null>(null);
  const editSessionRef = useRef<EditSession | null>(null);
  const autoEditInitialized = useRef(new Set<string>());

  // The annotation rows are the source of truth for the UI affordance. `editable`
  // is a cached convenience flag from the host and may be stale during reloads.
  const canEdit =
    Boolean(doc) &&
    !suggestions.some((item) => ['pending', 'conflicted'].includes(item.status)) &&
    !comments.some((item) => ['pending', 'sending', 'failed', 'unknown'].includes(item.status));

  const persistEdit = useCallback(
    async ({ showError = false } = {}) => {
      while (true) {
        const session = editSessionRef.current;
        if (!session || session.docId !== docId || session.baseVersion === null) {
          const error = Object.assign(new Error(t('edit.unavailable')), {
            code: 'EDIT_REQUIRES_UNANNOTATED_DOCUMENT',
          });
          if (showError) setEditSaveError(formatError(error));
          throw error;
        }
        if (session.saving) {
          try {
            await session.saving;
          } catch (error) {
            if (showError) setEditSaveError(formatError(error));
            throw error;
          }
          if (!session.dirty) return true;
          continue;
        }
        const content = editorRef.current?.getMarkdown();
        if (typeof content !== 'string') {
          const error = Object.assign(new Error(t('edit.editorNotReady')), {
            code: 'EDITOR_NOT_READY',
          });
          if (showError) setEditSaveError(formatError(error));
          throw error;
        }
        if (content === session.baseContent) {
          session.dirty = false;
          setEditDirty(false);
          setRemoteVersion(null);
          setEditSaveState('saved');
          return true;
        }
        const revision = session.revision;
        setEditSaveState('saving');
        session.savingContent = content;
        const saving = (async () => {
          try {
            const result = await updateDocument({
              docId: session.docId,
              baseVersion: session.baseVersion,
              content,
              operationId: requestId(),
            });
            if (editSessionRef.current !== session) return true;
            session.baseVersion = result?.version ?? session.baseVersion + 1;
            session.baseContent = content;
            session.remoteVersion = null;
            setRemoteVersion(null);
            session.dirty =
              session.revision !== revision || editorRef.current?.getMarkdown() !== content;
            setEditDirty(session.dirty);
            setEditSaveState(session.dirty ? 'unsaved' : 'saved');
            void reload(session.docId).catch(() => {});
            return true;
          } catch (error) {
            if (editSessionRef.current === session) {
              session.dirty = true;
              setEditDirty(true);
              setEditSaveState('error');
              if (showError) setEditSaveError(formatError(error));
            }
            throw error;
          } finally {
            session.saving = null;
            session.savingContent = null;
          }
        })();
        session.saving = saving;
        await saving;
        if (!session.dirty) return true;
      }
    },
    [updateDocument, docId, reload, t, formatError],
  );
  useEffect(() => {
    if (!editing || !editDirty) return;
    const timer = setTimeout(() => {
      persistEdit().catch(() => {});
    }, 700);
    return () => clearTimeout(timer);
  }, [editing, editDirty, editRevision, persistEdit]);
  useEffect(() => {
    if (editSaveState !== 'saved') return;
    const timer = setTimeout(
      () => setEditSaveState((state) => (state === 'saved' ? 'idle' : state)),
      2200,
    );
    return () => clearTimeout(timer);
  }, [editSaveState]);

  const startEditing = () => {
    if (!canEdit || !doc || !docId) {
      setMessage(t('edit.unavailable'));
      return;
    }
    captureModeScroll();
    setMessage('');
    setEditSaveError('');
    setSelection(null);
    editSessionRef.current = {
      docId,
      baseVersion: doc.version,
      baseContent: doc.content,
      revision: 0,
      dirty: false,
      saving: null,
    };
    setEditInitialContent(doc.content);
    setEditDirty(false);
    setRemoteVersion(null);
    setEditRevision(0);
    setEditSaveState('idle');
    setEditing(true);
  };
  const switchToReview = () =>
    perform(
      async () => {
        if (!docId) return false;
        captureModeScroll();
        await persistEdit({ showError: true });
        setEditing(false);
        editSessionRef.current = null;
        setEditInitialContent(null);
        setEditDirty(false);
        setRemoteVersion(null);
        setEditSaveState('idle');
        editorRef.current = null;
        setEditSaveError('');
        await reload(docId);
        return true;
      },
      { silent: true },
    );
  const discardEditDraftAndReload = async () => {
    if (!docId) return false;
    try {
      const latest = await reload(docId);
      if (!latest) return false;
      editSessionRef.current = {
        docId,
        baseVersion: latest.version,
        baseContent: latest.content,
        revision: 0,
        dirty: false,
        saving: null,
      };
      setEditInitialContent(latest.content);
      setEditDirty(false);
      setRemoteVersion(null);
      setEditRevision(0);
      setEditSaveState('idle');
      setEditSaveError('');
      return true;
    } catch (error) {
      setError(formatError(error));
      return false;
    }
  };
  const markEditDirty = () => {
    const session = editSessionRef.current;
    if (!session || session.docId !== docId) return;
    session.revision += 1;
    session.dirty = true;
    setEditDirty(true);
    setEditRevision(session.revision);
    setEditSaveState(session.saving ? 'saving' : 'unsaved');
  };
  const keepEditDraft = () => {
    const session = editSessionRef.current;
    if (session) session.dismissedRemoteVersion = remoteVersion;
    setRemoteVersion(null);
  };
  const dismissEditSaveError = () => {
    setEditSaveError('');
    setMessage('');
  };

  /** Adopt or reconcile a document the session just loaded. */
  const onDocumentLoaded = (id: string, next: ReviewDocument | null | undefined) => {
    if (id === autoEditDocId && !autoEditInitialized.current.has(id) && next) {
      autoEditInitialized.current.add(id);
      editSessionRef.current = {
        docId: id,
        baseVersion: next.version,
        baseContent: next.content ?? '',
        revision: 0,
        dirty: false,
        saving: null,
      };
      setEditing(true);
      setEditInitialContent(next.content ?? '');
      setEditDirty(false);
      setEditRevision(0);
      setEditSaveState('idle');
    }
    const session = editSessionRef.current;
    if (session && session.docId === id && !same(next?.version, session.baseVersion)) {
      if (!session.dirty && !session.saving) {
        session.baseVersion = next?.version ?? session.baseVersion;
        session.baseContent = next?.content ?? '';
        session.remoteVersion = null;
        setRemoteVersion(null);
        setEditInitialContent(next?.content ?? '');
        setEditSaveState('idle');
      } else if (
        session.dirty &&
        (!session.saving || next?.content !== session.savingContent) &&
        session.dismissedRemoteVersion !== next?.version
      ) {
        session.remoteVersion = next?.version ?? null;
        setRemoteVersion(next?.version ?? null);
      }
    }
  };

  /** Clear everything that belonged to the previous document. */
  const resetForDocument = () => {
    setEditing(false);
    editSessionRef.current = null;
    setEditInitialContent(null);
    setEditDirty(false);
    setEditRevision(0);
    setEditSaveState('idle');
    setRemoteVersion(null);
    editorRef.current = null;
  };

  return {
    canEdit,
    editing,
    editSaveError,
    editDirty,
    remoteVersion,
    editRevision,
    editInitialContent,
    editSaveState,
    keepEditDraft,
    dismissEditSaveError,
    discardEditDraftAndReload,
    editorRef,
    startEditing,
    switchToReview,
    markEditDirty,
    persistEdit,
    onDocumentLoaded,
    resetForDocument,
  };
}
