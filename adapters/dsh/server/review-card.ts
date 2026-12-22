/**
 * Review decision card: the Agent offers one card after finishing a review pass
 * so the user can accept the submitted suggestions without leaving the chat.
 *
 * The card is model-authored (`action-card` fence); this module registers the
 * host kind that validates and executes it, plus the skill that teaches the
 * model the exact fence. Only user actions accept suggestions.
 */
/** Kind id shared with the client body registration. */
export const REVIEW_CARD_ACTION = 'cospace-review';

/** Skill that documents the fence; model-invocable, not a user command. */
export const REVIEW_CARD_SKILL = 'cospace-review-card';

/** The fields a card may carry; extra fields are rejected rather than ignored. */
const CARD_FIELDS = new Set(['docId', 'suggestionIds', 'summary']);
const MAX_ID = 200;
const MAX_SUGGESTIONS = 50;
interface CardDetails {
  docId: string;
  suggestionIds: string[];
  summary?: string;
}
interface CardProposal {
  cardId: string;
  details: CardDetails;
}
interface ReviewCardSpace {
  decideBatch: (
    decisions: Array<{
      docId: string;
      suggestionId: string | number;
      decision: 'accept';
      operationId: string;
    }>,
  ) => unknown | Promise<unknown>;
  /** Optional fresh read used to accept only suggestions still pending now. */
  readDocument?: (
    docId: string,
  ) =>
    | { suggestions?: Array<{ id: string | number; status?: string }> }
    | null
    | undefined
    | Promise<{ suggestions?: Array<{ id: string | number; status?: string }> } | null | undefined>;
}
interface ReviewCardDecision {
  cardId: string;
  action: string;
  phase: string;
  data: Record<string, unknown>;
}
export interface ReviewCardScope {
  actionCards?: {
    register(kind: ReturnType<typeof createReviewCardKind>): () => void;
    record(agent: unknown, decision: ReviewCardDecision): void;
    skillProvider(candidate: Record<string, unknown>, load: () => Promise<unknown>): unknown;
  };
  skills?: { registerProvider(provider: unknown): () => void };
  effect(callback: () => void | (() => void), label: string): void;
  inject(names: ['skills'], callback: (scope: ReviewCardScope) => void): void;
}
export interface ReviewCardContext {
  inject(names: ['actionCards'], callback: (scope: ReviewCardScope) => void): void;
}

/** Minimal `safeParse` contract the card service calls; no runtime schema library here. */
const detailsSchema = {
  safeParse(value: unknown): { success: boolean; data?: CardDetails } {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return { success: false };
    const candidate = value as Partial<CardDetails> & Record<string, unknown>;
    if (Object.keys(candidate).some((key) => !CARD_FIELDS.has(key))) return { success: false };
    const { docId, suggestionIds, summary } = candidate;
    if (typeof docId !== 'string' || docId === '' || docId.length > MAX_ID)
      return { success: false };
    if (
      !Array.isArray(suggestionIds) ||
      suggestionIds.length < 1 ||
      suggestionIds.length > MAX_SUGGESTIONS
    )
      return { success: false };
    if (
      !suggestionIds.every((id) => typeof id === 'string' && id !== '' && id.length <= MAX_ID) ||
      new Set(suggestionIds).size !== suggestionIds.length
    )
      return { success: false };
    if (summary !== undefined && (typeof summary !== 'string' || summary.length > 500))
      return { success: false };
    return { success: true, data: { docId, suggestionIds, summary } };
  },
};

const SKILL_BODY = `# CoSpace review decision card

Use this skill only after \`space_suggest\` or \`space_suggest_batch\` submitted suggestions for a document in this turn. Do not offer a card for ordinary reads, for suggestions from an earlier turn you did not just submit, or when the user declined a card.

Offer exactly one card by ending the answer with a fenced block:

\`\`\`action-card
{"action":"cospace-review","title":"审阅完成：<document title>","brief":"<one sentence: how many suggestions you submitted>","details":{"docId":"<document id>","suggestionIds":["<suggestion id>", "..."],"summary":"<optional short summary of the changes>"}}
\`\`\`

Rules:
- Submit changes as suggestions; the user decides. Never claim a suggestion was applied unless the result says so.
- \`action\` is always \`cospace-review\`.
- \`docId\` and every \`suggestionIds\` entry come from this turn's tool results; never invent them. Convert numeric suggestion IDs to decimal strings for the card.
- List at most 50 suggestion ids and only successfully submitted suggestions whose current status is pending or conflicted. Omit failed batch items.
- The card accepts only listed suggestions that are still pending when the user confirms; conflicted suggestions must be reviewed or discarded in the document first.
- The card's accept action is a user decision and is atomic: if any listed suggestion cannot be accepted, none are accepted. Never claim suggestions were accepted unless the action reports success.
- Keep the title and brief in the user's language. Do not repeat the card anywhere else in the answer.`;

/**
 * Build the kind; exported separately so its decision loop is unit-testable.
 * @param {object} options - document service and the decision recorder.
 * @param {{decide: Function}} options.space - review service.
 * @param {(agent: object, decision: object) => void} options.record - records the card result.
 * @returns {object} ActionCardKind.
 */
export function createReviewCardKind({
  space,
  record,
}: {
  space: ReviewCardSpace;
  record: (agent: unknown, decision: ReviewCardDecision) => void;
}) {
  return {
    action: REVIEW_CARD_ACTION,
    details: detailsSchema,
    verbs: { 'accept-all': { writes: true } },
    openPhases: [],
    statusGuidance:
      'A CoSpace review card was decided. "accepted" means the listed suggestions are now applied to the accepted document; read the document again before quoting its content.',
    statusFields: ['docId', 'accepted', 'failed'],
    async act(agent: unknown, proposal: CardProposal) {
      const { docId, suggestionIds } = proposal.details;
      let actionableIds = [...suggestionIds];
      let acceptedCount = 0;
      let failedCount = 0;
      try {
        if (typeof space.readDocument === 'function') {
          const document = await space.readDocument(docId);
          if (!document || !Array.isArray(document.suggestions))
            throw Object.assign(new Error('Document unavailable'), {
              code: 'DOCUMENT_NOT_FOUND',
            });
          const pending = new Set(
            document.suggestions
              .filter((item) => item && item.status === 'pending')
              .map((item) => String(item.id)),
          );
          // Another window may have accepted or rejected some listed items.
          // Only the still-pending remainder can be accepted; conflicts stay
          // for an explicit review in the document.
          actionableIds = suggestionIds.filter((id) => pending.has(id));
        }
        if (actionableIds.length === 0)
          throw Object.assign(new Error('No pending suggestions'), {
            code: 'SUGGESTION_CONFLICT',
          });
        const decisions = actionableIds.map((suggestionId: string) => ({
          docId,
          // Card JSON carries ids as strings; the store keys them as integers.
          suggestionId: /^\d+$/.test(suggestionId) ? Number(suggestionId) : suggestionId,
          decision: 'accept' as const,
          // Deterministic per card and suggestion, so a retried action replays
          // instead of deciding twice.
          operationId: `cospace-review:${proposal.cardId}:${suggestionId}`.slice(0, 200),
        }));
        const result = await space.decideBatch(decisions);
        if (Array.isArray(result) && result.length > 0) {
          const results = result as Array<{ status?: unknown }>;
          acceptedCount = results.filter((item) => item && item.status === 'accepted').length;
          failedCount = results.filter(
            (item) => item && item.status !== 'accepted' && item.status !== 'already_decided',
          ).length;
        } else {
          acceptedCount = decisions.length;
          failedCount = 0;
        }
      } catch {
        acceptedCount = 0;
        failedCount = suggestionIds.length;
      }
      const phase = failedCount === 0 ? 'accepted' : 'failed';
      const decision = {
        cardId: proposal.cardId,
        action: REVIEW_CARD_ACTION,
        phase,
        data: { docId, accepted: acceptedCount, failed: failedCount },
      };
      record(agent, decision);
      return { status: 'settled', decision };
    },
    dismissal(proposal: CardProposal) {
      return { docId: proposal.details.docId };
    },
  };
}

/**
 * Register the kind and the skill that teaches the fence.
 * @param {object} ctx - DSH host plugin context.
 * @param {{space: object}} options - review service shared with the UI API.
 */
export function registerReviewCard(ctx: ReviewCardContext, { space }: { space: ReviewCardSpace }) {
  ctx.inject(['actionCards'], (scope: ReviewCardScope) => {
    const cards = scope.actionCards;
    // A host without the card service keeps today's behaviour; the tool flow
    // never depends on the card.
    if (!cards || typeof cards.register !== 'function') return;
    scope.effect(
      () =>
        cards.register(
          createReviewCardKind({
            space,
            record: (agent: unknown, decision: ReviewCardDecision) => cards.record(agent, decision),
          }),
        ),
      'dsh-space: review card kind',
    );
    scope.inject(['skills'], (skillScope: ReviewCardScope) => {
      const skills = skillScope.skills;
      if (!skills || typeof skills.registerProvider !== 'function') return;
      const candidate = {
        name: REVIEW_CARD_SKILL,
        description:
          'Offer the CoSpace review decision card right after space_suggest submitted suggestions for a document the user asked to review or revise: it lets the user accept them in the conversation. Not for reads, for comments alone, or when no suggestion was submitted in this turn.',
        invocation: { modelInvocable: true, userInvocable: false },
        provider: 'dsh-plugin-space',
        source: 'bundled',
        rank: 600,
        locator: null,
      };
      skillScope.effect(
        () =>
          skills.registerProvider(
            cards.skillProvider(candidate, async () => {
              const { rank: _rank, locator: _locator, ...summary } = candidate;
              return { ...summary, content: SKILL_BODY };
            }),
          ),
        'dsh-space: review card skill',
      );
    });
  });
}
