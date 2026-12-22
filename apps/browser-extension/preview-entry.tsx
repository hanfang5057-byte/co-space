import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ADAPTER_CONTRACT_VERSION,
  createReviewApi,
  resolveAdapterCapabilities,
  validateReviewApiResult,
  type HostCapability,
  type ReviewApiMethod,
  type ReviewApiResultMap,
  type ReviewApiRequestMap,
} from '../../packages/adapter-contract/src/index.ts';
import {
  SpaceDocumentView,
  type SpaceAdapter,
  useSpaceReview,
} from '../../packages/review-ui/src/SpaceApp.tsx';
import { SpaceAlertDialog } from '../../packages/review-ui/src/SpaceDialog.tsx';
import { useCurrentUser } from '../../packages/review-ui/src/current-user.ts';
import { BROWSER_EXTENSION_VERSION } from './version.ts';
import { en, translate, zh } from '../../packages/review-ui/src/locale.ts';
import { themeRootProps } from '../../packages/review-ui/src/theme/index.ts';
import '../../packages/review-ui/src/space.css';
import './popup-tokens.css';
import './preview.css';

const dictionary = document.documentElement.lang === 'zh' ? zh : en;
const t = (key: string, vars?: Record<string, string | number>) => translate(dictionary, key, vars);

/** Read the document locator from the local review URL. The Host validates it independently. */
function documentId(): string | null {
  const encoded = /^\/review\/([A-Za-z0-9_-]{1,1067})\/$/.exec(location.pathname)?.[1];
  if (!encoded) return null;
  try {
    const bytes = Uint8Array.from(atob(encoded.replaceAll('-', '+').replaceAll('_', '/')), (char) =>
      char.charCodeAt(0),
    );
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes) || null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Adapt the full shared document view to the document-scoped Host endpoints. */
function editorAdapter(): SpaceAdapter {
  const capabilities: HostCapability[] = ['files.export.save'];
  if (typeof navigator.clipboard?.writeText === 'function') capabilities.push('clipboard.write');
  return {
    prompts: {},
    clipboard: { writeText: (text) => navigator.clipboard.writeText(text) },
    reviewApi: createReviewApi({
      async request<K extends ReviewApiMethod>(
        method: K,
        args: ReviewApiRequestMap[K],
      ): Promise<ReviewApiResultMap[K]> {
        const response = await fetch('api', {
          method: 'POST',
          credentials: 'omit',
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({ method, args }),
        });
        if (!response.ok)
          throw new Error(t(response.status === 403 ? 'error.forbidden' : 'error.unavailable'));
        const data: unknown = await response.json();
        if (!isRecord(data)) throw new Error(t('error.unavailable'));
        if (isRecord(data.error) && typeof data.error.code === 'string')
          throw Object.assign(new Error(t('error.genericAction')), { code: data.error.code });
        return validateReviewApiResult(method, data.result);
      },
    }),
    files: {
      async saveExport(file) {
        const address = URL.createObjectURL(
          new Blob([new Uint8Array(file.bytes)], { type: file.type }),
        );
        const anchor = document.createElement('a');
        anchor.href = address;
        anchor.download = file.name;
        anchor.click();
        window.setTimeout(() => URL.revokeObjectURL(address), 1000);
        return true;
      },
    },
    capabilities: resolveAdapterCapabilities(
      {
        id: 'cospace-review-editor',
        version: BROWSER_EXTENSION_VERSION,
        contractVersion: ADAPTER_CONTRACT_VERSION,
        capabilities,
      },
      capabilities,
    ),
  };
}

/** Present the shared document UI and keep it synced with scoped Host events. */
function ReviewPreview({ docId, adapter }: { docId: string; adapter: SpaceAdapter }) {
  const [closed, setClosed] = useState(false);
  const review = useSpaceReview(adapter.reviewApi.request, docId, null, t, adapter);
  const user = useCurrentUser(adapter.identity?.getCurrentUser);
  const { reload } = review;

  useEffect(() => {
    const events = new EventSource('events');
    const refresh = () => {
      void reload(docId)
        .then((snapshot) => {
          if (snapshot === null) {
            events.close();
            setClosed(true);
          }
        })
        .catch(() => {});
    };
    const close = () => {
      events.close();
      setClosed(true);
    };
    events.onmessage = refresh;
    events.addEventListener('closed', close);
    const poll = window.setInterval(() => {
      if (events.readyState === EventSource.CONNECTING) refresh();
    }, 5000);
    return () => {
      events.close();
      window.clearInterval(poll);
    };
  }, [docId, reload]);

  return (
    <div {...themeRootProps('sidebar', { className: 'space-app space-sidebar-app' })}>
      {closed || !review.doc ? (
        <main className="space-preview-loading" aria-live="polite">
          {closed ? t('error.unavailable') : review.error || t('empty.loading')}
        </main>
      ) : (
        <>
          <SpaceDocumentView
            review={review}
            docId={docId}
            user={user}
            adapter={adapter}
            sessionId={null}
            surface="sidebar"
            t={t}
          />
          <SpaceAlertDialog
            open={Boolean(review.error)}
            title={t('dialog.errorTitle')}
            description={review.error}
            closeLabel={t('dialog.close')}
            confirmLabel={t('dialog.dismiss')}
            onClose={review.dismissError}
          />
        </>
      )}
    </div>
  );
}

const root = document.getElementById('root');
const docId = documentId();
if (root) {
  const renderer = createRoot(root);
  renderer.render(
    docId ? (
      <ReviewPreview docId={docId} adapter={editorAdapter()} />
    ) : (
      <main role="alert">{t('error.unavailable')}</main>
    ),
  );
}
