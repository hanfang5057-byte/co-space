import { DraftOptions } from './DraftOptions.tsx';
import { useContext, useEffect, useRef, useState } from 'react';
import { ListTree } from 'lucide-react';
import { DraftGuardContext } from './service-context.ts';
import { useCurrentUser } from './current-user.ts';
import { supportsCapability } from '../../adapter-contract/src/index.ts';
import { SpaceAlertDialog, SpaceDialog } from './SpaceDialog.tsx';
import type { ReviewController } from './use-space-review.ts';
import type { SpaceAdapter } from './space-adapter.ts';
import type { Translator } from './locale.ts';
import { defaultT } from './locale.ts';
import {
  SpaceAgentPromptDialog,
  copyTextWithFallback,
  useDocumentExport,
} from './DocumentActions.tsx';
import { SpaceDocumentPreferencesDialog, useDocumentPreferences } from './DocumentPreferences.tsx';
import type { DocumentPreferences } from './DocumentPreferences.tsx';
import { ModeSwitch, ReviewToolsMenu, SpaceSurfaceHeader } from './ReviewControls.tsx';
import { SpaceReviewSurface } from './SpaceReviewSurface.tsx';

/** Shared document page used in the workbench and host document tabs. */
interface SpaceDocumentViewProps {
  review: ReviewController;
  docId: string | null;
  user: ReturnType<typeof useCurrentUser>;
  adapter: SpaceAdapter;
  sessionId: string | null;
  t?: Translator;
  surface?: 'page' | 'sidebar';
  leading?: React.ReactNode;
  busy?: boolean;
}

export function SpaceDocumentView({
  review,
  docId,
  user,
  adapter,
  sessionId,
  t = defaultT,
  surface = 'page',
  leading = null,
  busy = false,
}: SpaceDocumentViewProps) {
  const { exporting, exportDocument } = useDocumentExport({ docId, adapter, t });
  const preferences = useDocumentPreferences({ docId, adapter, t });
  const registerDraftGuard = useContext(DraftGuardContext)?.register;
  const draftState = useRef<{ review: ReviewController; preferences: DocumentPreferences } | null>(
    null,
  );
  draftState.current = { review, preferences };
  const hasDraft = Boolean(
    review.editDirty ||
    review.draft.trim() ||
    (preferences.open &&
      (preferences.busy || preferences.text !== (preferences.saved?.content || ''))),
  );
  useEffect(() => {
    if (!hasDraft && !review.editing) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (!hasDraft && !draftState.current?.review.hasUnsavedInput()) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [hasDraft, review.editing]);
  useEffect(
    () =>
      registerDraftGuard?.({
        isDirty: () => {
          const state = draftState.current;
          if (!state) return false;
          const { review: current, preferences: prefs } = state;
          return Boolean(
            current.hasUnsavedInput() ||
            current.draft.trim() ||
            (prefs.open && (prefs.busy || prefs.text !== (prefs.saved?.content || ''))),
          );
        },
        prepare: async () => {
          const state = draftState.current;
          if (!state) return true;
          const { review: current, preferences: prefs } = state;
          if (
            current.draft.trim() ||
            (prefs.open && (prefs.busy || prefs.text !== (prefs.saved?.content || '')))
          )
            return false;
          if (current.editing) {
            try {
              if (!(await current.persistEdit({ showError: true }))) return false;
            } catch {
              return false;
            }
          }
          return true;
        },
      }),
    [registerDraftGuard],
  );
  const [promptTask, setPromptTask] = useState<{
    kind: 'create' | 'review';
    docId?: string;
  } | null>(null);
  const [exportError, setExportError] = useState('');
  const [compareOpen, setCompareOpen] = useState(false);
  const [confirmLoadOpen, setConfirmLoadOpen] = useState(false);
  const [confirmDiscardDraftOpen, setConfirmDiscardDraftOpen] = useState(false);
  const [loadingLatest, setLoadingLatest] = useState(false);
  const [loadLatestError, setLoadLatestError] = useState('');
  const [draftCopyState, setDraftCopyState] = useState<'copied' | 'failed' | ''>('');
  useEffect(() => {
    if (draftCopyState !== 'copied') return;
    const timer = setTimeout(() => setDraftCopyState(''), 2000);
    return () => clearTimeout(timer);
  }, [draftCopyState]);
  const [retrying, setRetrying] = useState(false);
  const [outlineOpen, setOutlineOpen] = useState(false);
  const outlineButtonRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    setCompareOpen(false);
    setConfirmLoadOpen(false);
    setConfirmDiscardDraftOpen(false);
    setLoadingLatest(false);
    setLoadLatestError('');
    setDraftCopyState('');
    setRetrying(false);
    setOutlineOpen(false);
  }, [docId]);
  const draftText = () =>
    review.editorRef.current?.getMarkdown?.() ??
    review.editInitialContent ??
    review.doc?.content ??
    '';
  const copyDraft = async () => {
    try {
      await copyTextWithFallback(draftText(), adapter.clipboard?.writeText);
      setDraftCopyState('copied');
    } catch {
      setDraftCopyState('failed');
    }
  };
  const retrySave = async () => {
    setRetrying(true);
    try {
      await review.persistEdit({ showError: false });
    } catch {
      // Keep retries in the nonmodal panel. Navigation still requests the blocking dialog.
    } finally {
      setRetrying(false);
    }
  };
  const loadLatest = async () => {
    setLoadingLatest(true);
    setLoadLatestError('');
    try {
      if (await review.discardEditDraftAndReload()) {
        setConfirmLoadOpen(false);
        setCompareOpen(false);
      } else setLoadLatestError(t('edit.loadLatestFailed'));
    } catch {
      setLoadLatestError(t('edit.loadLatestFailed'));
    } finally {
      setLoadingLatest(false);
    }
  };
  const retryReload = async () => {
    if (!docId) return;
    try {
      await review.reload(docId);
    } catch {
      // The controller records the failure without closing the draft.
    }
  };
  const discardDraft = () => {
    if (!review.discardEditDraft()) return;
    setConfirmDiscardDraftOpen(false);
    void retryReload();
  };
  const notice =
    review.remoteFailure?.code ??
    (review.editDirty && review.remoteVersion !== null
      ? 'version-' + review.remoteVersion
      : review.editSaveState === 'error'
        ? 'error'
        : '');
  const remoteDeleted = review.remoteFailure?.code === 'DOCUMENT_NOT_FOUND';
  const visibleComments = review.comments.filter(
    (comment) => !['sent', 'processed'].includes(comment.status),
  );
  const draftOptions = review.editing && (
    <DraftOptions key={docId} notice={notice} t={t}>
      {!review.remoteFailure && (!review.editDirty || review.remoteVersion === null) && (
        <div className="space-draft-safety" role="status">
          <span>
            {review.editSaveState === 'error'
              ? t('edit.autoSaveFailed')
              : review.editDirty
                ? t('edit.draftLocalNote')
                : t('edit.autoSaveHint')}
          </span>
          <div className="space-draft-safety-actions">
            {review.editSaveState === 'error' && (
              <button type="button" disabled={retrying} onClick={() => void retrySave()}>
                {t('edit.retrySave')}
              </button>
            )}
            <button type="button" onClick={() => void copyDraft()}>
              {t('edit.copyDraft')}
            </button>
          </div>
        </div>
      )}
      {review.remoteFailure !== null && (
        <div className="space-remote-change is-remote-failure" role="alert">
          <span>{remoteDeleted ? t('edit.remoteDeleted') : t('edit.remoteUnavailable')}</span>
          <div>
            <button type="button" onClick={() => void copyDraft()}>
              {t('edit.copyDraft')}
            </button>
            {!remoteDeleted && (
              <button type="button" onClick={() => void retryReload()}>
                {t('edit.retryLoad')}
              </button>
            )}
            <button
              type="button"
              onClick={() => {
                setLoadLatestError('');
                setConfirmDiscardDraftOpen(true);
              }}
            >
              {t('edit.discardDraft')}
            </button>
          </div>
        </div>
      )}
      {!review.remoteFailure && review.editDirty && review.remoteVersion !== null && (
        <div className="space-remote-change" role="status">
          <span>{review.remoteKept ? t('edit.remoteKept') : t('edit.remoteChanged')}</span>
          <div>
            <button type="button" onClick={() => void copyDraft()}>
              {t('edit.copyDraft')}
            </button>
            {!review.remoteKept && (
              <button type="button" onClick={review.keepEditDraft}>
                {t('edit.keepDraft')}
              </button>
            )}
            <button type="button" onClick={() => setCompareOpen(true)}>
              {t('edit.compare')}
            </button>
            <button
              type="button"
              onClick={() => {
                setLoadLatestError('');
                setConfirmLoadOpen(true);
              }}
            >
              {t('edit.loadLatest')}
            </button>
          </div>
        </div>
      )}
      {draftCopyState === 'failed' && <p role="alert">{t('edit.copyFailed')}</p>}
    </DraftOptions>
  );
  const tools = review.doc ? (
    <ReviewToolsMenu
      exporting={exporting}
      onExport={(format) => {
        void exportDocument(format).then((ok) => {
          if (!ok) setExportError(t('export.failed'));
        });
      }}
      onReview={
        adapter.prompts
          ? () => setPromptTask({ kind: 'review', docId: docId ?? undefined })
          : undefined
      }
      onPreferences={() => preferences.openPreferences('document')}
      onOpenPage={
        surface === 'sidebar' && Boolean(docId) && adapter.navigation?.openDocumentInPage
          ? () => adapter.navigation?.openDocumentInPage?.(docId!)
          : undefined
      }
      canExport={supportsCapability(adapter.capabilities, 'files.export.save')}
      t={t}
    />
  ) : null;
  return (
    <>
      <SpaceSurfaceHeader
        surface={surface}
        leading={leading}
        tools={tools}
        viewTools={
          review.doc ? (
            <>
              {' '}
              <button
                ref={outlineButtonRef}
                type="button"
                className={`space-outline-toggle${outlineOpen ? ' is-active' : ''}`}
                aria-label={t('outline.toggle')}
                aria-expanded={outlineOpen}
                title={t('outline.title')}
                onClick={() => setOutlineOpen((open) => !open)}
              >
                <ListTree size={15} aria-hidden="true" />
                <span>{t('outline.title')}</span>
              </button>
              <ModeSwitch
                review={review}
                busy={busy}
                t={t}
                onRequestReview={
                  adapter.prompts
                    ? () => setPromptTask({ kind: 'review', docId: docId ?? undefined })
                    : undefined
                }
              />
            </>
          ) : null
        }
        review={review}
        sessionId={sessionId}
        adapter={adapter}
        t={t}
        showSend={!review.editing && visibleComments.length > 0}
      />
      {draftCopyState === 'copied' && (
        <div className="space-copy-toast" role="status">
          {t('edit.draftCopied')}
        </div>
      )}
      {!review.doc ? (
        <main className="space-preview-loading" aria-live="polite">
          {review.message || t('empty.loading')}
        </main>
      ) : (
        <main className="space-main">
          <SpaceReviewSurface
            review={review}
            user={user}
            adapter={adapter}
            t={t}
            dockEditorToolbar
            draftOptions={draftOptions}
            outlineOpen={outlineOpen}
            onOutlineClose={() => {
              setOutlineOpen(false);
              outlineButtonRef.current?.focus();
            }}
          />
        </main>
      )}
      <SpaceDialog
        open={compareOpen && review.remoteVersion !== null}
        onClose={() => setCompareOpen(false)}
        labelledBy={`${docId ?? 'doc'}-compare-title`}
        title={t('edit.compareTitle')}
        closeLabel={t('dialog.close')}
        className="space-compare-dialog"
        actions={
          <>
            <button type="button" autoFocus onClick={() => setCompareOpen(false)}>
              {t('edit.keepEditing')}
            </button>
            <button
              type="button"
              className="is-danger"
              onClick={() => {
                setCompareOpen(false);
                setLoadLatestError('');
                setConfirmLoadOpen(true);
              }}
            >
              {t('edit.loadLatest')}
            </button>
          </>
        }
      >
        <p>{t('edit.compareHint', { version: review.remoteVersion ?? '' })}</p>
        <div className="space-compare-columns">
          <section>
            <h3>{t('edit.compareLocal')}</h3>
            <pre>{review.editInitialContent ?? ''}</pre>
          </section>
          <section>
            <h3>{t('edit.compareRemote', { version: review.remoteVersion ?? '' })}</h3>
            <pre>{review.remoteContent ?? ''}</pre>
          </section>
        </div>
      </SpaceDialog>
      <SpaceDialog
        open={confirmLoadOpen && review.remoteVersion !== null}
        onClose={() => {
          if (loadingLatest) return;
          setConfirmLoadOpen(false);
          setLoadLatestError('');
        }}
        labelledBy={`${docId ?? 'doc'}-discard-title`}
        title={t('edit.discardConfirmTitle')}
        closeLabel={t('dialog.close')}
        className="space-discard-draft-dialog"
        actions={
          <>
            <button
              type="button"
              autoFocus
              disabled={loadingLatest}
              onClick={() => {
                setConfirmLoadOpen(false);
                setLoadLatestError('');
              }}
            >
              {t('home.cancel')}
            </button>
            <button
              type="button"
              className="is-danger"
              disabled={loadingLatest}
              onClick={() => void loadLatest()}
            >
              {t('edit.discardConfirmAction')}
            </button>
          </>
        }
      >
        <p role="alert">
          {t('edit.discardConfirmDescription', { version: review.remoteVersion ?? '' })}
        </p>
        {loadLatestError && (
          <p className="space-draft-error" role="alert">
            {loadLatestError}
          </p>
        )}
      </SpaceDialog>
      <SpaceDialog
        open={confirmDiscardDraftOpen}
        onClose={() => setConfirmDiscardDraftOpen(false)}
        labelledBy={`${docId ?? 'doc'}-discard-draft-title`}
        title={t('edit.discardConfirmTitle')}
        closeLabel={t('dialog.close')}
        className="space-discard-draft-dialog"
        actions={
          <>
            <button type="button" autoFocus onClick={() => setConfirmDiscardDraftOpen(false)}>
              {t('home.cancel')}
            </button>
            <button type="button" className="is-danger" onClick={discardDraft}>
              {t('edit.discardConfirmAction')}
            </button>
          </>
        }
      >
        <p role="alert">{t('edit.discardDraftDescription')}</p>
      </SpaceDialog>
      <SpaceAlertDialog
        open={Boolean(exportError)}
        title={t('dialog.errorTitle')}
        description={exportError}
        closeLabel={t('dialog.close')}
        confirmLabel={t('dialog.dismiss')}
        onClose={() => setExportError('')}
      />
      <SpaceAgentPromptDialog
        task={promptTask}
        adapter={adapter}
        t={t}
        onClose={() => setPromptTask(null)}
      />
      <SpaceDocumentPreferencesDialog preferences={preferences} t={t} />
    </>
  );
}
