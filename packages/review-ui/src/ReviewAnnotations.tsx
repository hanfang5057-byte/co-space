import { useContext, useEffect, useState } from 'react';
import { Trash2, Check, X } from 'lucide-react';
import type { ReviewComment } from '@cospace/adapter-contract';
import type { Suggestion } from '@cospace/review-core';
import userDefaultAvatar from './assets/avatars/user-default.png';
import { agentAvatars } from './agents.generated.ts';
import type { Translator } from './locale.ts';
import type { ReviewUIComment } from './review-comments.ts';
import { SampleExperienceContext } from './sample-experience-context.ts';

const suggestionStatusKeys = {
  pending: 'suggestion.pendingStatus',
  accepted: 'suggestion.acceptedStatus',
  rejected: 'suggestion.rejectedStatus',
  conflicted: 'suggestion.conflictedStatus',
};

function AnnotationAvatar({
  avatarUrl,
  variant = '',
}: {
  avatarUrl?: string | null;
  variant?: string;
}) {
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setFailed(false);
  }, [avatarUrl]);
  const fallback = agentAvatars[variant] || userDefaultAvatar;
  return (
    <span
      className={`space-annotation-avatar${avatarUrl && !failed ? ' is-image' : ''}`}
      aria-hidden="true"
    >
      {avatarUrl && !failed ? (
        <img
          src={avatarUrl}
          alt=""
          loading="lazy"
          referrerPolicy="no-referrer"
          onError={() => setFailed(true)}
        />
      ) : (
        <img src={fallback} alt="" />
      )}
    </span>
  );
}

/**
 * Render a persisted attribution: a known Agent keeps its localized name, an
 * unknown label is shown exactly as written, and `agent` reads as "AI 助手".
 *
 * A label is self-declared, so it is display text only; never derive permission
 * or identity comparison from it.
 */
function agentDisplayName(agent: string, t: Translator): string {
  const key = `agent.${agent}`;
  const translated = t(key);
  return translated === key ? agent : translated;
}

function AnnotationIdentity({
  name,
  createdAt,
  fallback,
  fallbackTime = '',
  avatarUrl = null,
  avatarVariant = '',
}: {
  name?: string | null;
  createdAt?: string | null;
  fallback: string;
  fallbackTime?: string;
  avatarUrl?: string | null;
  avatarVariant?: string;
}) {
  const displayName = name || fallback;
  const time =
    createdAt && Number.isFinite(Date.parse(createdAt))
      ? new Intl.DateTimeFormat(undefined, {
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
        }).format(new Date(createdAt))
      : '';
  return (
    <div className="space-annotation-identity">
      <AnnotationAvatar avatarUrl={avatarUrl} variant={avatarVariant} />
      <span className="space-annotation-byline">
        <strong>{displayName}</strong>
        {(time || fallbackTime) && (
          <time dateTime={time ? (createdAt ?? undefined) : undefined}>{time || fallbackTime}</time>
        )}
      </span>
    </div>
  );
}

export function CommentBalloon({
  comment,
  author,
  active,
  busy,
  t,
  statusText,
  confirming,
  onAskDelete,
  onConfirmDelete,
  onCancelDelete,
  onActivate,
  setRef,
  style,
  className = '',
  readOnly = false,
  onPointerEnter,
  onPointerLeave,
}: {
  comment: ReviewUIComment;
  author?: ReviewUIComment['author'] | null;
  active: boolean;
  busy: boolean;
  t: Translator;
  statusText(comment: ReviewComment): string;
  confirming: boolean;
  onAskDelete(id: string): void;
  onConfirmDelete(id: string): void;
  onCancelDelete(): void;
  onActivate(id: string): void;
  setRef(id: string, element: HTMLElement | null): void;
  style?: React.CSSProperties;
  className?: string;
  readOnly?: boolean;
  onPointerEnter?: React.PointerEventHandler<HTMLElement>;
  onPointerLeave?: React.PointerEventHandler<HTMLElement>;
}) {
  const visibleStatus = comment.status;
  const locked = busy || comment.status === 'sending';
  const status =
    comment.status === 'pending'
      ? comment.stale
        ? t('comment.staleStatus')
        : null
      : `${statusText(comment)}${comment.stale ? t('comment.stale') : ''}`;
  const authorName = author?.name || (author?.signedIn ? t('comment.accountUser') : null);
  return (
    <article
      className={`space-annotation-balloon space-comment-balloon${active ? ' is-active' : ''}${comment.stale ? ' is-stale' : ''}${confirming ? ' is-confirming' : ''} ${className}`}
      data-comment-id={comment.id}
      ref={(el) => setRef(comment.id, el)}
      style={style}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onClick={() => onActivate(comment.id)}
    >
      <AnnotationIdentity
        name={authorName}
        avatarUrl={author?.avatarUrl}
        createdAt={comment.createdAt}
        fallback={t('comment.author')}
      />
      {status && (
        <div className="space-annotation-head">
          <span className={`space-comment-status is-${visibleStatus}`}>{status}</span>
        </div>
      )}
      <p className="space-comment-body">{comment.body}</p>
      {(comment.processing?.suggestions?.length || 0) > 0 && (
        <div className="space-comment-processing-meta">
          {t('comment.relatedSuggestions', {
            states: (comment.processing?.suggestions || [])
              .map((item) =>
                suggestionStatusKeys[item.status]
                  ? t(suggestionStatusKeys[item.status])
                  : item.status,
              )
              .join('、'),
          })}
        </div>
      )}
      {!readOnly && (
        <button
          type="button"
          className="space-annotation-action space-comment-delete-icon"
          disabled={locked}
          aria-label={t('comment.delete')}
          title={t('comment.delete')}
          onClick={(event) => {
            event.stopPropagation();
            onAskDelete(comment.id);
          }}
        >
          <Trash2 size={18} strokeWidth={2} aria-hidden="true" />
        </button>
      )}
      {!readOnly && confirming && (
        <div
          className="space-comment-footer is-confirming"
          onClick={(event) => event.stopPropagation()}
        >
          <span className="space-comment-confirm-text">{t('comment.deleteConfirm')}</span>
          <button
            type="button"
            className="space-comment-delete is-danger"
            disabled={locked}
            onClick={() => onConfirmDelete(comment.id)}
          >
            {t('comment.delete')}
          </button>
          <button
            type="button"
            className="space-comment-delete"
            disabled={locked}
            onClick={() => onCancelDelete()}
          >
            {t('comment.cancel')}
          </button>
        </div>
      )}
    </article>
  );
}

/** Render a compact decision card linked to an inline preview difference. */
export function SuggestionBalloon({
  item,
  active,
  busy,
  t,
  onActivate,
  onDecide,
  setRef,
  style,
  className = '',
  readOnly = false,
  onPointerEnter,
  onPointerLeave,
}: {
  item: Suggestion;
  active: boolean;
  busy: boolean;
  t: Translator;
  onActivate(): void;
  onDecide(decision: 'accept' | 'reject'): void;
  setRef(id: string, element: HTMLElement | null): void;
  style?: React.CSSProperties;
  className?: string;
  readOnly?: boolean;
  onPointerEnter?: React.PointerEventHandler<HTMLElement>;
  onPointerLeave?: React.PointerEventHandler<HTMLElement>;
}) {
  const conflicted = item.status === 'conflicted';
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  useEffect(() => {
    setConfirmDiscard(false);
  }, [item.id, item.status]);
  const sampleSuggestion = useContext(SampleExperienceContext);
  const agent =
    item.author && ['workbuddy', 'claude', 'codex', 'deepseek', 'glm'].includes(item.author)
      ? item.author
      : 'agent';
  return (
    <article
      className={`space-annotation-balloon space-suggestion-balloon${active ? ' is-active' : ''}${conflicted ? ' is-conflicted' : ''} ${className}`}
      data-suggestion-card={item.id}
      ref={(el) => setRef(item.id, el)}
      style={style}
      onPointerEnter={onPointerEnter}
      onPointerLeave={onPointerLeave}
      onClick={onActivate}
    >
      <div className="space-suggestion-head">
        <AnnotationIdentity
          name={sampleSuggestion ? t('sample.suggestionAuthor') : agentDisplayName(agent, t)}
          avatarVariant={sampleSuggestion ? 'agent' : agent}
          createdAt={item.createdAt}
          fallback={t('agent.agent')}
          fallbackTime={t('suggestion.unknownTime')}
        />
        {!readOnly && !conflicted && (
          <div className="space-suggestion-actions">
            <button
              type="button"
              className="space-annotation-action is-accept"
              disabled={busy}
              aria-label={t('action.accept')}
              title={t('action.accept')}
              onClick={(event) => {
                event.stopPropagation();
                onDecide('accept');
              }}
            >
              <Check size={18} strokeWidth={2} aria-hidden="true" />
            </button>
            <button
              type="button"
              className="space-annotation-action is-reject"
              disabled={busy}
              aria-label={t('action.reject')}
              title={t('action.reject')}
              onClick={(event) => {
                event.stopPropagation();
                onDecide('reject');
              }}
            >
              <X size={18} strokeWidth={2} aria-hidden="true" />
            </button>
          </div>
        )}
      </div>
      <div className="space-suggestion-change">
        <p>{item.explanation?.trim() || t('suggestion.noExplanation')}</p>
      </div>
      {conflicted && (
        <div className="space-suggestion-meta">
          <span className="space-suggestion-conflict">{t('suggestion.conflicted')}</span>
          {!readOnly && !confirmDiscard && (
            <button
              type="button"
              className="space-suggestion-discard"
              disabled={busy}
              onClick={(event) => {
                event.stopPropagation();
                setConfirmDiscard(true);
              }}
            >
              {t('suggestion.discard')}
            </button>
          )}
          {!readOnly && confirmDiscard && (
            <div
              className="space-suggestion-discard-confirm"
              onClick={(event) => event.stopPropagation()}
            >
              <span>{t('suggestion.discardConfirm')}</span>
              <button
                type="button"
                className="is-danger"
                disabled={busy}
                onClick={(event) => {
                  event.stopPropagation();
                  onDecide('reject');
                }}
              >
                {t('suggestion.discard')}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={(event) => {
                  event.stopPropagation();
                  setConfirmDiscard(false);
                }}
              >
                {t('comment.cancel')}
              </button>
            </div>
          )}
        </div>
      )}
    </article>
  );
}
