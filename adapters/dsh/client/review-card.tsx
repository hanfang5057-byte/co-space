/** Body of the CoSpace review decision card rendered under an answer. */
import { useCallback, useEffect, useRef, useState } from 'react';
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
  cardId?: string;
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

/** Stable per confirmed snapshot, so a retried approval replays instead of deciding twice. */
export function approvalOperationId(
  cardId: string,
  docId: string,
  revision: number,
  suggestionIds: readonly string[],
): string {
  const input = JSON.stringify([cardId, docId, revision, suggestionIds]);
  let hash = 2166136261;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `cospace-review:${revision}:${(hash >>> 0).toString(16)}:${cardId}`.slice(0, 200);
}

export function createReviewCardBody({
  adapter,
  t,
}: {
  adapter: CardAdapter;
  t: CardTranslator;
}): React.ComponentType<CardBodyProps> {
  return function SpaceReviewCard({ proposal, decision }: CardBodyProps) {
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

    const requestSeq = useRef(0);
    const reloadLatest = useCallback(
      async (loading = false): Promise<CardDocument | null> => {
        const seq = ++requestSeq.current;
        if (docId === '') {
          setDocState({ status: 'unavailable', doc: null });
          return null;
        }
        if (loading) setDocState({ status: 'loading', doc: null });
        try {
          const latest = await adapter.reviewApi.request('readDocument', { docId });
          if (seq !== requestSeq.current) return null;
          if (!latest) {
            setDocState({ status: 'unavailable', doc: null });
            return null;
          }
          const next = latest as CardDocument;
          setDocState({ status: 'ready', doc: next });
          return next;
        } catch {
          if (seq === requestSeq.current) setDocState({ status: 'unavailable', doc: null });
          return null;
        }
      },
      [adapter, docId],
    );

    useEffect(() => {
      void reloadLatest(true);
      return () => {
        requestSeq.current += 1;
      };
    }, [reloadLatest, reloadToken]);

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
          if (event.type === 'changed' && event.documentId === docId) void reloadLatest();
        });
      } catch {
        unsubscribe = undefined;
      }
      return () => {
        live = false;
        unsubscribe?.();
      };
    }, [adapter, docId, reloadLatest]);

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

    const revision = docState.status === 'ready' ? docState.doc.revision : undefined;
    const bindable = ready && typeof revision === 'number' && Number.isSafeInteger(revision);
    const cardId =
      typeof proposal?.cardId === 'string' && proposal.cardId !== '' ? proposal.cardId : docId;
    const applyDocument = (next: CardDocument) => {
      requestSeq.current += 1;
      setDocState({ status: 'ready', doc: next });
    };

    const acceptAll = async () => {
      if (!bindable || busy || phase !== undefined || count === 0 || revision === undefined) return;
      const confirmedIds = [...actionableIds];
      setBusy(true);
      setError('');
      setNotice('');
      try {
        const response = await adapter.reviewApi.request('decideBatch', {
          docId,
          revision,
          suggestionIds: confirmedIds,
          operationId: approvalOperationId(cardId, docId, revision, confirmedIds),
        });
        if (response.document) applyDocument(response.document as CardDocument);
        else await reloadLatest();
      } catch (failure: unknown) {
        const code =
          failure !== null && typeof failure === 'object' && 'code' in failure
            ? String((failure as { code?: unknown }).code)
            : '';
        if (
          code === 'VERSION_CONFLICT' ||
          code === 'DECISION_CONFLICT' ||
          code === 'SUGGESTION_CONFLICT'
        )
          setNotice(t('card.changed'));
        else setError(t('card.failed'));
        // A failed recheck must keep the card unavailable, never leave the old
        // snapshot actionable.
        await reloadLatest();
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
        : docState.status === 'unavailable' || !bindable
          ? t('card.unavailable')
          : count > 0
            ? t('card.count', { count })
            : t('card.none');
    const acceptLabel = busy
      ? t('card.accepting')
      : !bindable || count === 0
        ? t('card.acceptUnavailable')
        : t('card.acceptCount', { count });
    const actions = [
      {
        key: 'accept',
        label: acceptLabel,
        primary: true,
        disabled: busy || phase !== undefined || !bindable || count === 0,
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
        note={
          docState.status === 'unavailable'
            ? t('card.docHint')
            : !bindable
              ? t('card.unavailable')
              : null
        }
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
