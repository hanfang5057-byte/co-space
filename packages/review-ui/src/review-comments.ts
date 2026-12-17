import type { ReviewComment } from '@cospace/adapter-contract';

export const statusKeys = {
  pending: 'status.pending',
  sending: 'status.sending',
  sent: 'status.sent',
  failed: 'status.failed',
  unknown: 'status.unknown',
  processed: 'status.processed',
};

export type ReviewUIComment = ReviewComment & {
  stale?: boolean;
  resolved?: { from: number; to: number } | null;
  author?: { name?: string; signedIn?: boolean; avatarUrl?: string };
};

/**
 * One comment balloon in the margin rail or the stacked mobile fallback.
 * @param {object} props - comment, active/checked state, and actions.
 * @returns {React.ReactElement} a Word-style comment card.
 */
/** A host running an older server may not return `resolved`; its anchor is current when not stale. */
export function commentRange(comment: ReviewUIComment): { from: number; to: number } | null {
  return (
    comment.resolved ||
    (!comment.stale &&
    comment.anchor &&
    Number.isInteger(comment.anchor.from) &&
    Number.isInteger(comment.anchor.to)
      ? { from: comment.anchor.from, to: comment.anchor.to }
      : null)
  );
}
