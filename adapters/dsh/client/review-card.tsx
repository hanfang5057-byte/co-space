/** Body of the CoSpace review decision card rendered under an answer. */
import { useEffect, useState } from 'react';
import type { SpaceAdapter } from '../../../packages/review-ui/src/SpaceApp.tsx';
import { SpaceLargeCard, clipCardText } from './large-card.tsx';

/** Kind id shared with the host registration. */
export const REVIEW_CARD_ACTION = 'cospace-review';

const MAX_CHANGES = 3;
const CARD_CLIP = 90;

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
interface CardDocument {
  title?: string | null;
  suggestions?: Array<{
    id: string | number;
    explanation?: string | null;
    expected?: string | null;
    replacement?: string | null;
  }>;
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
    const [docState, setDocState] = useState<CardDocState>({ status: 'loading', doc: null });
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const phase = decision?.phase;

    useEffect(() => {
      let live = true;
      setDocState({ status: 'loading', doc: null });
      if (typeof details.docId !== 'string' || details.docId === '') {
        setDocState({ status: 'unavailable', doc: null });
        return () => {
          live = false;
        };
      }
      adapter.reviewApi
        .request('readDocument', { docId: details.docId })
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
    }, [adapter, details.docId]);

    const doc = docState.doc;
    const title = doc?.title || details.docId || t('header.untitled');
    const matched = (docState.status === 'ready' ? (docState.doc.suggestions ?? []) : []).filter(
      (suggestion) => suggestionIds.includes(String(suggestion.id)),
    );
    const changes = matched.slice(0, MAX_CHANGES);
    const count = matched.length;

    const acceptAll = async () => {
      setBusy(true);
      setError('');
      try {
        const result = await act('accept-all');
        if (result === undefined) setError(t('card.failed'));
      } catch {
        setError(t('card.failed'));
      } finally {
        setBusy(false);
      }
    };

    const subtitle =
      docState.status === 'loading'
        ? t('card.loading')
        : count > 0
          ? t('card.count', { count })
          : t('card.none');
    return (
      <SpaceLargeCard
        title={title}
        subtitle={subtitle}
        note={
          docState.status === 'unavailable'
            ? t('card.docHint', { count: suggestionIds.length })
            : null
        }
        error={error !== '' ? error : null}
        actions={[
          {
            key: 'accept',
            label: busy
              ? t('card.accepting')
              : t('card.acceptCount', { count: suggestionIds.length }),
            primary: true,
            disabled: busy || phase !== undefined,
            onClick: () => {
              void acceptAll();
            },
          },
          {
            key: 'view',
            label: t('card.view'),
            onClick: () => {
              if (!details.docId) return;
              void Promise.resolve(adapter.navigation?.openDocument?.(details.docId)).catch(
                () => {},
              );
            },
          },
        ]}
      >
        {changes.length > 0 && (
          <ul className="space-card-large-changes">
            {changes.map((change) => (
              <li key={change.id} className="space-card-large-change">
                {change.explanation && (
                  <p className="space-card-large-why">
                    {clipCardText(change.explanation, CARD_CLIP)}
                  </p>
                )}
                <div className="space-card-large-diff">
                  <span className="is-removed">
                    {clipCardText(change.expected, CARD_CLIP) || t('card.insert')}
                  </span>
                  <span className="is-added">{clipCardText(change.replacement, CARD_CLIP)}</span>
                </div>
              </li>
            ))}
            {count > changes.length && (
              <li className="space-card-large-more">
                {t('card.more', { count: count - changes.length })}
              </li>
            )}
          </ul>
        )}
      </SpaceLargeCard>
    );
  };
}
