import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import {
  validateReviewApiResult,
  type ReviewApiMethod,
  type ReviewApiResultMap,
} from '../../packages/adapter-contract/src/index.ts';
import {
  ReviewZoomControls,
  SpaceReviewSurface,
  useSpaceReview,
} from '../../packages/review-ui/src/SpaceApp.tsx';
import { en, translate, zh } from '../../packages/review-ui/src/locale.ts';
import { themeRootProps } from '../../packages/review-ui/src/theme/index.ts';
import '../../packages/review-ui/src/space.css';
import './preview.css';

// The server derives the actual document ID from the link grant on every request.
const previewDocument = 'preview';
const dictionary = document.documentElement.lang === 'zh' ? zh : en;
const t = (key: string, vars?: Record<string, string | number>) => translate(dictionary, key, vars);

async function request<K extends ReviewApiMethod>(method: K): Promise<ReviewApiResultMap[K]> {
  if (method !== 'readDocument') throw new Error(t('error.forbidden'));
  const response = await fetch('document', { credentials: 'omit' });
  if (response.status === 404) return validateReviewApiResult(method, null);
  if (!response.ok) throw new Error(t('error.unavailable'));
  const data: unknown = await response.json();
  return validateReviewApiResult(method, data);
}

/** Present the shared review surface with actions disabled and a document-scoped event stream. */
function ReviewPreview() {
  const [closed, setClosed] = useState(false);
  const review = useSpaceReview(request, previewDocument, null, t);
  const { reload } = review;

  useEffect(() => {
    const events = new EventSource('events');
    const refresh = () => {
      void reload(previewDocument)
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
  }, [reload]);

  return (
    <div {...themeRootProps('sidebar', { className: 'space-app space-sidebar-app' })}>
      {closed || !review.doc ? (
        <main className="space-preview-loading" aria-live="polite">
          {closed ? t('error.unavailable') : review.error || t('empty.loading')}
        </main>
      ) : (
        <>
          <header className="space-sidebar-toolbar">
            <ReviewZoomControls review={review} t={t} />
          </header>
          <main className="space-main">
            <SpaceReviewSurface review={review} readOnly t={t} />
          </main>
        </>
      )}
    </div>
  );
}

const root = document.getElementById('root');
if (root) createRoot(root).render(<ReviewPreview />);
