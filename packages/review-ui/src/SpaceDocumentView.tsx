import { useContext, useEffect, useRef, useState } from 'react';
import { DraftGuardContext } from './service-context.ts';
import { useCurrentUser } from './current-user.ts';
import { supportsCapability } from '../../adapter-contract/src/index.ts';
import { SpaceAlertDialog } from './SpaceDialog.tsx';
import type { ReviewController } from './use-space-review.ts';
import type { SpaceAdapter } from './space-adapter.ts';
import type { Translator } from './locale.ts';
import { defaultT } from './locale.ts';
import { SpaceAgentPromptDialog, useDocumentExport } from './DocumentActions.tsx';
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
    if (!hasDraft) return;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', beforeUnload);
    return () => window.removeEventListener('beforeunload', beforeUnload);
  }, [hasDraft]);
  useEffect(
    () =>
      registerDraftGuard?.({
        isDirty: () => {
          const state = draftState.current;
          if (!state) return false;
          const { review: current, preferences: prefs } = state;
          return Boolean(
            current.editDirty ||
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
          if (current.editDirty) {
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
  const visibleComments = review.comments.filter(
    (comment) => !['sent', 'processed'].includes(comment.status),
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
        viewTools={review.doc ? <ModeSwitch review={review} busy={busy} t={t} /> : null}
        review={review}
        sessionId={sessionId}
        adapter={adapter}
        t={t}
        showSend={!review.editing && visibleComments.length > 0}
      />
      {!review.doc ? (
        <main className="space-preview-loading" aria-live="polite">
          {review.message || t('empty.loading')}
        </main>
      ) : (
        <main className="space-main">
          {review.editing && review.editDirty && review.remoteVersion !== null && (
            <div className="space-remote-change" role="status">
              <span>{t('edit.remoteChanged')}</span>
              <div>
                <button type="button" onClick={review.keepEditDraft}>
                  {t('edit.keepDraft')}
                </button>
                <button type="button" onClick={() => review.discardEditDraftAndReload()}>
                  {t('edit.loadLatest')}
                </button>
              </div>
            </div>
          )}
          <SpaceReviewSurface
            review={review}
            user={user}
            adapter={adapter}
            t={t}
            dockEditorToolbar
          />
        </main>
      )}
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
