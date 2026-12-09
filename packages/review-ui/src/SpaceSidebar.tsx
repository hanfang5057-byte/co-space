import { ServiceGate } from './ServiceGate.tsx';
/** Right-Sidebar tab body and chip title for one Space document. */
import { useEffect } from 'react';
import { useCurrentUser } from './current-user.ts';
import { rememberDocumentTitle, useDocumentTitle } from './document-titles.ts';
import { errorText, translate, zh } from './locale.ts';
import { documentIdFromResource } from './space-reference.ts';
import { SpaceAlertDialog } from './SpaceDialog.tsx';
import { SpaceDocumentView, useSpaceReview } from './SpaceApp.tsx';
import { themeRootProps } from './theme/index.ts';
import { useDocumentChangeSync } from './use-document-change-sync.ts';
import type { SpaceAdapter } from './SpaceApp.tsx';
interface SidebarProps {
  useTabInfo: () => { tab: { contentId: string } };
  adapter: SpaceAdapter;
  t?: (key: string, vars?: Record<string, string | number>) => string;
  theme?: { tokens?: Record<string, string> };
}

const fallbackT = (key: string, vars: Record<string, string | number> = {}) =>
  translate(zh, key, vars);

/**
 * Review one Space document inside the right Sidebar.
 *
 * The tab is a resource tab, so its address survives a reload; the document id
 * is read from the tab content address rather than page navigation parameters.
 * The surface is the same review controller and the same header the Space page
 * uses, so the two entry points cannot drift: the Sidebar renders it compact
 * (no brand lockup, which stays page-level; the tab chip carries the title)
 * but shares the tools menu, the review/edit switch, zoom and the one send
 * action. Export, the Agent handoff and the document preferences are document
 * actions, so they are reachable here too, through the same controllers the
 * page uses.
 * @param {object} props - tab information hook, session id, optional creator, and locale seat.
 * @returns {React.ReactElement} the scrollable document review surface.
 */
function SpaceSidebarContent({ useTabInfo, adapter, t = fallbackT, theme }: SidebarProps) {
  const { tab } = useTabInfo();
  const docId = (adapter.navigation?.parseDocumentLink || documentIdFromResource)(tab.contentId);
  const sessionId = adapter.conversation?.current?.id || null;
  const requestApi: SpaceAdapter['reviewApi']['request'] = adapter.reviewApi.request;
  const user = useCurrentUser(adapter.identity?.getCurrentUser);
  const review = useSpaceReview(requestApi, docId, sessionId, t, adapter);
  // The Sidebar tab is kept mounted, so without this subscription an open tab
  // would keep showing the snapshot it loaded at open time while the Agent and
  // the page moved on.
  useDocumentChangeSync(adapter, {
    docId,
    revision: review.doc?.revision ?? null,
    revisionRef: review.revisionRef,
    reload: review.reload,
    // There is no document list in the tab; reloading a deleted document lets
    // the host's DOCUMENT_NOT_FOUND reach the shared alert dialog.
    onDeleted: () => {
      if (docId) void review.reload(docId).catch((error) => review.setError(errorText(error, t)));
    },
  });
  useEffect(() => {
    if (docId && review.doc?.title)
      rememberDocumentTitle(docId, review.doc.title, (method, args) => requestApi(method, args));
  }, [docId, review.doc?.title, requestApi]);
  return (
    <div
      {...themeRootProps('sidebar', {
        className: 'space-app space-sidebar-app',
        tokens: (theme ?? adapter?.theme)?.tokens,
      })}
    >
      <SpaceDocumentView
        surface="sidebar"
        review={review}
        docId={docId}
        user={user}
        adapter={adapter}
        sessionId={sessionId}
        t={t}
      />
      <div className="space-message" role="status" aria-live="polite">
        {review.doc ? review.message : ''}
      </div>
      <SpaceAlertDialog
        open={Boolean(review.error)}
        title={t('dialog.errorTitle')}
        description={review.error}
        closeLabel={t('dialog.close')}
        confirmLabel={t('dialog.dismiss')}
        onClose={review.dismissError}
      />
    </div>
  );
}

export function SpaceSidebarDocument({ useTabInfo, adapter, t = fallbackT, theme }: SidebarProps) {
  return (
    <ServiceGate adapter={adapter} t={t} theme={theme} surface="sidebar">
      {(guarded) => (
        <SpaceSidebarContent useTabInfo={useTabInfo} adapter={guarded} t={t} theme={theme} />
      )}
    </ServiceGate>
  );
}

/**
 * The tab chip title, kept live while the title cache settles.
 * @param {object} props - tab information hook and locale seat.
 * @returns {React.ReactElement} the document title or the generic label.
 */
export function SpaceSidebarTitle({ useTabInfo, adapter, t = fallbackT }: SidebarProps) {
  const { tab } = useTabInfo();
  const docId = (adapter.navigation?.parseDocumentLink || documentIdFromResource)(tab.contentId);
  const requestApi: SpaceAdapter['reviewApi']['request'] = adapter.reviewApi.request;
  const title = useDocumentTitle(docId, requestApi as never);
  return <>{title || t('sidebar.title')}</>;
}
