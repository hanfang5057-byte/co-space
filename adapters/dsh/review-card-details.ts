/**
 * Validation for the review card's `details` payload.
 *
 * The Host action kind and the browser body share this schema so an invalid
 * card shows the frame's fallback instead of exposing actions the Host refuses.
 */
export const REVIEW_CARD_FIELDS = new Set(['docId', 'suggestionIds', 'summary']);
export const REVIEW_CARD_MAX_ID = 200;
export const REVIEW_CARD_MAX_SUGGESTIONS = 50;

export interface ReviewCardDetails {
  docId: string;
  suggestionIds: string[];
  summary?: string;
}

/** Parse one model-authored `details` object without coercing legacy values. */
export function parseReviewCardDetails(value: unknown): ReviewCardDetails | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).some((key) => !REVIEW_CARD_FIELDS.has(key))) return null;
  const { docId, suggestionIds, summary } = candidate;
  if (typeof docId !== 'string' || docId === '' || docId.length > REVIEW_CARD_MAX_ID) return null;
  if (
    !Array.isArray(suggestionIds) ||
    suggestionIds.length < 1 ||
    suggestionIds.length > REVIEW_CARD_MAX_SUGGESTIONS
  )
    return null;
  if (
    !suggestionIds.every(
      (id) => typeof id === 'string' && id !== '' && id.length <= REVIEW_CARD_MAX_ID,
    ) ||
    new Set(suggestionIds).size !== suggestionIds.length
  )
    return null;
  if (summary !== undefined && (typeof summary !== 'string' || summary.length > 500)) return null;
  return {
    docId,
    suggestionIds: suggestionIds as string[],
    ...(summary === undefined ? {} : { summary: summary as string }),
  };
}

/** Minimal `safeParse` face consumed by the Host action-card service. */
export const reviewCardDetailsSchema = {
  safeParse(value: unknown): { success: true; data: ReviewCardDetails } | { success: false } {
    const data = parseReviewCardDetails(value);
    return data === null ? { success: false } : { success: true, data };
  },
};
