import { RULES } from '../../../packages/agent-contract/src/index.ts';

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
- ${RULES.decisions}
- \`action\` is always \`cospace-review\`.
- \`docId\` and every \`suggestionIds\` entry come from this turn's tool results; never invent them. Convert numeric suggestion IDs to decimal strings for the card.
- List at most 50 suggestion ids and only successfully submitted suggestions whose current status is pending or conflicted. Omit failed batch items.
- The card's accept action is a user decision and is atomic: if any listed suggestion cannot be accepted, none are accepted. Never claim suggestions were accepted unless the action reports success.
- Keep the title and brief in the user's language. Do not repeat the card anywhere else in the answer.`;

/** Whether the tool result reports a submitted suggestion that is still open. */
function openSuggestionIds(payload: unknown): string[] {
  const value =
    payload !== null && typeof payload === 'object' ? (payload as { suggestions?: unknown }) : {};
  const list = Array.isArray(value.suggestions)
    ? (value.suggestions as Array<{ id?: unknown; status?: unknown }>)
    : null;
  if (list === null) return [];
  return list
    .filter(
      (item): item is { id: string; status: string } =>
        (item.status === 'pending' || item.status === 'conflicted') && typeof item.id === 'string',
    )
    .map((item) => item.id);
}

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
      const decisions = suggestionIds.map((suggestionId: string) => ({
        docId,
        // Card JSON carries ids as strings; the store keys them as integers.
        suggestionId: /^\d+$/.test(suggestionId) ? Number(suggestionId) : suggestionId,
        decision: 'accept' as const,
        // Deterministic per card and suggestion, so a retried action replays
        // instead of deciding twice.
        operationId: `cospace-review:${proposal.cardId}:${suggestionId}`.slice(0, 200),
      }));
      let accepted = [];
      let failed = [];
      try {
        await space.decideBatch(decisions);
        accepted = [...suggestionIds];
      } catch (error: unknown) {
        const code =
          error !== null &&
          typeof error === 'object' &&
          'code' in error &&
          typeof error.code === 'string'
            ? error.code
            : 'FAILED';
        failed = suggestionIds.map((suggestionId: string) => ({ suggestionId, code }));
      }
      const phase = failed.length === 0 ? 'accepted' : 'failed';
      const decision = {
        cardId: proposal.cardId,
        action: REVIEW_CARD_ACTION,
        phase,
        data: { docId, accepted: accepted.length, failed: failed.length },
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

/** Suggest only the suggestions a fresh read still reports as open. */
export { openSuggestionIds };
