/** Body of the CoSpace review decision card rendered under an answer. */
import { useEffect, useState } from 'react';
import type { SpaceAdapter } from '../../../packages/review-ui/src/SpaceApp.tsx';
import { SpaceLargeCard } from './large-card.tsx';

/** Kind id shared with the host registration. */
export const REVIEW_CARD_ACTION = 'cospace-review';

/**
 * Build the body component so it closes over the host adapter and translator.
 * @param {{adapter: object, t: Function}} options - host adapter and reviewer copy.
 * @returns {React.ComponentType<object>} the card body.
 */
interface CardProposal {
  details?: { suggestionIds?: unknown; docId?: string };
}
type CardDecision = { phase?: string } | null | undefined;
type CardAdapter = Pick<SpaceAdapter, 'reviewApi' | 'navigation'>;
type CardTranslator = (key: string, vars?: Record<string, string | number>) => string;
type CardAction = (action: string) => Promise<unknown>;
interface CardBodyProps {
  proposal?: CardProposal | null;
  decision?: CardDecision;
  act: CardAction;
}
interface CardSuggestion {
  id: string | number;
  status?: string;
  explanation?: string | null;
  expected?: string | null;
  replacement?: string | null;
}
interface CardDocument {
  title?: string | null;
  version?: number;
  revision?: number;
  suggestions?: CardSuggestion[];
}
type CardDocState =
  { status: 'loading' | 'unavailable'; doc: null } | { status: 'ready'; doc: CardDocument };

export function createReviewCardBody({
  adapter,
  t,
}: {
  adapter: CardAdapter;
  t: CardTranslator;
}): React.ComponentType<CardBodyProps> {
  return function SpaceReviewCard({ proposal, decision, act }: CardBodyProps) {
    const details = proposal?.details ?? {};
    const suggestionIds = Array.isArray(details.suggestionIds)
      ? details.suggestionIds.map(String)
      : [];
    const docId = typeof details.docId === 'string' ? details.docId : '';
    const [docState, setDocState] = useState<CardDocState>({ status: 'loading', doc: null });
    const [reloadToken, setReloadToken] = useState(0);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [notice, setNotice] = useState('');
    const [navError, setNavError] = useState('');
    const [navBusy, setNavBusy] = useState(false);
    const phase = decision?.phase;

    useEffect(() => {
      let live = true;
      setDocState({ status: 'loading', doc: null });
      if (docId === '') {
        setDocState({ status: 'unavailable', doc: null });
        return () => {
          live = false;
        };
      }
      adapter.reviewApi
        .request('readDocument', { docId })
        .then((doc) => {
          if (live && doc) setDocState({ status: 'ready', doc: doc as CardDocument });
          else if (live) setDocState({ status: 'unavailable', doc: null });
        })
        .catch(() => {
          if (live) setDocState({ status: 'unavailable', doc: null });
        });
      return () => {
        live = false;
      };
    }, [adapter, docId, reloadToken]);

    useEffect(() => {
      if (docId === '') return;
      const subscribe = adapter.reviewApi.subscribeChanges;
      if (typeof subscribe !== 'function') return;
      let live = true;
      let unsubscribe: (() => void) | undefined;
      try {
        unsubscribe = subscribe.call(adapter.reviewApi, (event) => {
          if (!live) return;
          if (event.type === 'reset') {
            setReloadToken((token) => token + 1);
            return;
          }
          if (event.type !== 'changed' || event.documentId !== docId) return;
          void adapter.reviewApi
            .request('readDocument', { docId })
            .then((doc) => {
              if (!live) return;
              if (doc) setDocState({ status: 'ready', doc: doc as CardDocument });
              else setDocState({ status: 'unavailable', doc: null });
            })
            .catch(() => {
              if (live) setDocState({ status: 'unavailable', doc: null });
            });
        });
      } catch {
        unsubscribe = undefined;
      }
      return () => {
        live = false;
        unsubscribe?.();
      };
    }, [adapter, docId]);

    const doc = docState.doc;
    const title = doc?.title || docId || t('header.untitled');
    const listed =
      docState.status === 'ready'
        ? (docState.doc.suggestions ?? []).filter(
            (suggestion) =>
              suggestionIds.includes(String(suggestion.id)) &&
              (suggestion.status === 'pending' || suggestion.status === 'conflicted'),
          )
        : [];
    const actionable = listed.filter((suggestion) => suggestion.status === 'pending');
    const conflicted = listed.filter((suggestion) => suggestion.status === 'conflicted');
    const actionableIds = actionable.map((suggestion) => String(suggestion.id));
    const skipped = Math.max(0, suggestionIds.length - listed.length);
    const count = actionable.length;
    const ready = docState.status === 'ready';

    const refreshDocument = async (): Promise<CardDocument | null> => {
      if (docId === '') return null;
      const latest = await adapter.reviewApi.request('readDocument', { docId });
      if (!latest) return null;
      const next = latest as CardDocument;
      setDocState({ status: 'ready', doc: next });
      return next;
    };

    const acceptAll = async () => {
      if (!ready || busy || phase !== undefined || count === 0) return;
      setBusy(true);
      setError('');
      setNotice('');
      try {
        // Re-read immediately before the decision. If anything changed while
        // the user was confirming, show the new list and ask for confirmation
        // again instead of applying a stale range of suggestions.
        const latest = await refreshDocument();
        if (!latest) {
          setError(t('card.failed'));
          return;
        }
        const latestActionable = (latest.suggestions ?? [])
          .filter(
            (suggestion) =>
              suggestionIds.includes(String(suggestion.id)) && suggestion.status === 'pending',
          )
          .map((suggestion) => String(suggestion.id));
        const changed =
          latest.version !== docState.doc?.version ||
          latest.revision !== docState.doc?.revision ||
          latestActionable.length !== actionableIds.length ||
          latestActionable.some((id, index) => id !== actionableIds[index]);
        if (changed) {
          setNotice(t('card.changed'));
          return;
        }
        const result = await act('accept-all');
        const decision =
          result !== null && typeof result === 'object' && 'decision' in result
            ? (result as { decision?: { phase?: unknown } }).decision
            : null;
        if (result === undefined || decision?.phase === 'failed') {
          setError(t('card.failed'));
          await refreshDocument().catch(() => null);
        }
      } catch {
        setError(t('card.failed'));
        await refreshDocument().catch(() => null);
      } finally {
        setBusy(false);
      }
    };

    const openSidebar = async () => {
      if (docId === '') {
        setNavError(t('card.openFailed'));
        return;
      }
      setNavError('');
      setNavBusy(true);
      try {
        const open = adapter.navigation?.openDocument;
        if (typeof open !== 'function') throw new Error('Navigation unavailable');
        const result: unknown = await open.call(adapter.navigation, docId);
        if (result === false) throw new Error('Navigation failed');
      } catch {
        setNavError(t('card.openFailed'));
      } finally {
        setNavBusy(false);
      }
    };

    const openInPage = () => {
      setNavError('');
      try {
        const open = adapter.navigation?.openDocumentInPage;
        if (typeof open !== 'function') throw new Error('Page navigation unavailable');
        open.call(adapter.navigation, docId);
      } catch {
        setNavError(t('card.openFailed'));
      }
    };

    const subtitle =
      docState.status === 'loading'
        ? t('card.loading')
        : docState.status === 'unavailable'
          ? t('card.unavailable')
          : count > 0
            ? t('card.count', { count })
            : t('card.none');
    const acceptLabel = busy
      ? t('card.accepting')
      : !ready || count === 0
        ? t('card.acceptUnavailable')
        : t('card.acceptCount', { count });
    const actions = [
      {
        key: 'accept',
        label: acceptLabel,
        primary: true,
        disabled: busy || phase !== undefined || !ready || count === 0,
        onClick: () => {
          void acceptAll();
        },
      },
      {
        key: 'view',
        label: navError ? t('card.retry') : t('card.view'),
        disabled: navBusy,
        onClick: () => {
          void openSidebar();
        },
      },
    ];
    if (navError && typeof adapter.navigation?.openDocumentInPage === 'function') {
      actions.push({
        key: 'page',
        label: t('card.openInPage'),
        disabled: false,
        onClick: openInPage,
      });
    }
    if (docState.status === 'unavailable') {
      actions.push({
        key: 'reload',
        label: t('card.reload'),
        disabled: false,
        onClick: () => setReloadToken((token) => token + 1),
      });
    }
    return (
      <SpaceLargeCard
        title={title}
        subtitle={subtitle}
        note={docState.status === 'unavailable' ? t('card.docHint') : null}
        error={error !== '' ? error : null}
        actions={actions}
      >
        {docState.status === 'loading' && (
          <p className="space-card-large-note">{t('card.loading')}</p>
        )}
        {notice && (
          <p className="space-card-large-note" role="status">
            {notice}
          </p>
        )}
        {navError && (
          <p className="space-card-large-error" role="alert">
            {navError}
          </p>
        )}
        {skipped > 0 && (
          <p className="space-card-large-note">{t('card.skipped', { count: skipped })}</p>
        )}
        {conflicted.length > 0 && (
          <p className="space-card-large-note" role="status">
            {t('card.conflicts', { count: conflicted.length })}
          </p>
        )}
        {listed.length > 0 && (
          <ul className="space-card-large-changes">
            {listed.map((change, index) => (
              <li key={change.id} className="space-card-large-change">
                <details className="space-card-change-details">
                  <summary>
                    <span className="space-card-change-index">{index + 1}</span>
                    <span className="space-card-change-explain">
                      {change.explanation?.trim() || t('suggestion.noExplanation')}
                    </span>
                    {change.status === 'conflicted' && (
                      <span className="space-card-change-status">
                        {t('suggestion.conflictedStatus')}
                      </span>
                    )}
                  </summary>
                  <div className="space-card-change-full">
                    <div className="space-card-change-side">
                      <span className="space-card-change-label">{t('card.expected')}</span>
                      <pre className="is-removed">{change.expected || t('card.insert')}</pre>
                    </div>
                    <div className="space-card-change-side">
                      <span className="space-card-change-label">{t('card.replacement')}</span>
                      <pre className="is-added">{change.replacement ?? ''}</pre>
                    </div>
                  </div>
                </details>
              </li>
            ))}
          </ul>
        )}
        {ready && listed.length === 0 && <p className="space-card-large-note">{t('card.none')}</p>}
      </SpaceLargeCard>
    );
  };
}
