/** Body of the CoSpace review decision card rendered under an answer. */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ComponentType,
  type ReactNode,
} from 'react';
import type { SpaceAdapter } from '../../../packages/review-ui/src/SpaceApp.tsx';
import { parseReviewCardDetails, type ReviewCardDetails } from '../review-card-details.ts';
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
  details?: unknown;
}
type CardDecision = { phase?: string } | null | undefined;
type CardAdapter = Pick<SpaceAdapter, 'reviewApi' | 'navigation'>;
type CardTranslator = (key: string, vars?: Record<string, string | number>) => string;
type CardAction = (action: string, payload?: Record<string, unknown>) => Promise<unknown>;
interface FoldedTextProps {
  readonly text: string;
  readonly expandLabel: string;
  readonly collapseLabel: string;
}
interface CardBodyProps {
  proposal?: CardProposal | null;
  decision?: CardDecision;
  summary?: ReactNode;
  fallback?: ReactNode;
  Folded?: ComponentType<FoldedTextProps>;
  t?: CardTranslator;
  act: CardAction;
}
interface ReviewCardContentProps {
  details: ReviewCardDetails;
  decision?: CardDecision;
  summary?: ReactNode;
  Folded?: ComponentType<FoldedTextProps>;
  t?: CardTranslator;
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
  t: fallbackT,
}: {
  adapter: CardAdapter;
  t: CardTranslator;
}): React.ComponentType<CardBodyProps> {
  function SpaceReviewCardContent({
    details,
    decision,
    summary,
    Folded,
    t: frameT,
    act,
  }: ReviewCardContentProps) {
    const t = frameT ?? fallbackT;
    const { docId, suggestionIds } = details;
    const [docState, setDocState] = useState<CardDocState>({ status: 'loading', doc: null });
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
    }, [reloadLatest]);

    useEffect(() => {
      if (docId === '') return;
      const subscribe = adapter.reviewApi.subscribeChanges;
      if (typeof subscribe !== 'function') return;
      let live = true;
      let unsubscribe: (() => void) | undefined;
      try {
        unsubscribe = subscribe.call(
          adapter.reviewApi,
          (event) => {
            if (!live) return;
            if (event.type === 'reset') {
              void reloadLatest(true);
              return;
            }
            if (event.type === 'changed' && event.documentId === docId) void reloadLatest(true);
          },
          (status) => {
            if (!live) return;
            if (status === 'connected') {
              void reloadLatest(true);
              return;
            }
            if (status === 'disconnected') {
              requestSeq.current += 1;
              setDocState({ status: 'unavailable', doc: null });
            }
          },
        );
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
    const acceptAll = async () => {
      if (!bindable || busy || phase !== undefined || count === 0 || revision === undefined) return;
      const confirmedIds = [...actionableIds];
      const seqAtStart = requestSeq.current;
      setBusy(true);
      setError('');
      setNotice('');
      try {
        const result = await act('accept-all', {
          revision,
          suggestionIds: confirmedIds,
        });
        // A newer read started while the approval was in flight: it owns the
        // displayed snapshot. Never overwrite that newer state with this reply.
        if (requestSeq.current !== seqAtStart) return;
        const record =
          result !== null && typeof result === 'object'
            ? (result as {
                status?: unknown;
                reason?: unknown;
                decision?: { phase?: unknown };
              })
            : null;
        if (record?.status === 'settled' && record.decision?.phase === 'accepted') {
          await reloadLatest(true);
        } else if (record?.status === 'refused' && record.reason === 'changed') {
          setNotice(t('card.changed'));
          await reloadLatest(true);
        } else {
          setError(t('card.failed'));
          await reloadLatest(true);
        }
      } catch {
        if (requestSeq.current !== seqAtStart) return;
        setError(t('card.failed'));
        // A failed recheck must keep the card unavailable, never leave the old
        // snapshot actionable.
        await reloadLatest(true);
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
        onClick: () => {
          void reloadLatest(true);
        },
      });
    }
    return (
      <SpaceLargeCard
        title={title}
        summary={summary}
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
            {listed.map((change, index) => {
              const explanation = change.explanation?.trim() || t('suggestion.noExplanation');
              return (
                <li key={change.id} className="space-card-large-change">
                  <div className="space-card-change-reason">
                    <span className="space-card-change-index">{index + 1}</span>
                    <div className="space-card-change-reason-body">
                      {Folded ? (
                        <Folded
                          text={explanation}
                          expandLabel={t('card.expand')}
                          collapseLabel={t('card.collapse')}
                        />
                      ) : (
                        <p className="space-card-change-explain">{explanation}</p>
                      )}
                      {change.status === 'conflicted' && (
                        <span className="space-card-change-status">
                          {t('suggestion.conflictedStatus')}
                        </span>
                      )}
                    </div>
                  </div>
                  <details className="space-card-change-details">
                    <summary>
                      <span className="space-card-change-details-label">{t('card.changes')}</span>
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
              );
            })}
          </ul>
        )}
        {ready && listed.length === 0 && <p className="space-card-large-note">{t('card.none')}</p>}
      </SpaceLargeCard>
    );
  }

  return function SpaceReviewCard(props: CardBodyProps) {
    const details = parseReviewCardDetails(props.proposal?.details);
    if (details === null) return <>{props.fallback ?? null}</>;
    return (
      <SpaceReviewCardContent
        details={details}
        decision={props.decision}
        summary={props.summary}
        Folded={props.Folded}
        t={props.t}
        act={props.act}
      />
    );
  };
}
