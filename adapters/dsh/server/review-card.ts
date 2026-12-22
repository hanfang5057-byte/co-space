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
  decideBatch(input: {
    docId: string;
    revision: number;
    suggestionIds: string[];
    operationId: string;
  }): unknown | Promise<unknown>;
}
interface ApprovalPayload {
  revision: number;
  suggestionIds: string[];
}
const APPROVAL_FIELDS = new Set(['revision', 'suggestionIds']);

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
- The card accepts only the exact document revision and pending suggestion IDs the user confirmed; if the document changed, the action is refused without writing and the user must review the refreshed list. Conflicted suggestions must be reviewed or discarded in the document first.
- The card's accept action is a user decision and is atomic: if any listed suggestion cannot be accepted, none are accepted. Never claim suggestions were accepted unless the action reports success.
- Keep the title and brief in the user's language. Do not repeat the card anywhere else in the answer.`;

function parseApprovalPayload(value: unknown, allowedIds: string[]): ApprovalPayload | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const candidate = value as Record<string, unknown>;
  if (Object.keys(candidate).some((key) => !APPROVAL_FIELDS.has(key))) return null;
  const { revision, suggestionIds } = candidate;
  if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 0) return null;
  if (
    !Array.isArray(suggestionIds) ||
    suggestionIds.length < 1 ||
    suggestionIds.length > MAX_SUGGESTIONS ||
    suggestionIds.some((id) => typeof id !== 'string' || id === '' || id.length > MAX_ID) ||
    new Set(suggestionIds).size !== suggestionIds.length
  )
    return null;
  const allowed = new Set(allowedIds);
  if (suggestionIds.some((id) => !allowed.has(id))) return null;
  return { revision, suggestionIds: suggestionIds as string[] };
}

function approvalOperationId(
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

function acceptedCount(result: unknown, requested: number): number {
  if (
    result &&
    typeof result === 'object' &&
    'results' in result &&
    Array.isArray((result as { results?: unknown }).results)
  ) {
    const results = (result as { results: Array<{ status?: unknown }> }).results;
    return results.filter((item) => item && item.status === 'accepted').length;
  }
  return requested;
}

/**
 * Build the kind. The card body sends the exact revision and pending IDs the
 * user confirmed as the host action payload; the kind validates that payload
 * and delegates the atomic write to the shared Review API. Legacy calls
 * without a valid snapshot payload are refused without writing or recording.
 * @param {object} options - shared review service and the decision recorder.
 * @param {{decideBatch: Function}} options.space - shared batch approval API.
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
    async act(
      agent: unknown,
      proposal: CardProposal,
      verb: string,
      payload?: Record<string, unknown>,
    ) {
      if (verb !== 'accept-all') return { status: 'refused', reason: 'unavailable' };
      const approval = parseApprovalPayload(payload, proposal.details.suggestionIds);
      if (!approval) return { status: 'refused', reason: 'invalid' };
      const { docId } = proposal.details;
      try {
        const result = await space.decideBatch({
          docId,
          revision: approval.revision,
          suggestionIds: approval.suggestionIds,
          operationId: approvalOperationId(
            proposal.cardId,
            docId,
            approval.revision,
            approval.suggestionIds,
          ),
        });
        if (acceptedCount(result, approval.suggestionIds.length) !== approval.suggestionIds.length)
          return { status: 'refused', reason: 'changed' };
        const decision = {
          cardId: proposal.cardId,
          action: REVIEW_CARD_ACTION,
          phase: 'accepted',
          data: {
            docId,
            accepted: approval.suggestionIds.length,
            failed: 0,
          },
        };
        record(agent, decision);
        return { status: 'settled', decision };
      } catch (error: unknown) {
        const code =
          error !== null &&
          typeof error === 'object' &&
          'code' in error &&
          typeof error.code === 'string'
            ? error.code
            : '';
        return {
          status: 'refused',
          reason:
            code === 'VERSION_CONFLICT' ||
            code === 'DECISION_CONFLICT' ||
            code === 'SUGGESTION_CONFLICT' ||
            code === 'OPERATION_ID_CONFLICT'
              ? 'changed'
              : 'unavailable',
        };
      }
    },
    dismissal(proposal: CardProposal) {
      return { docId: proposal.details.docId };
    },
  };
}

/**
 * Register the kind and the skill that teaches the fence.
 * @param {object} ctx - DSH host plugin context.
 * @param {{space: object}} options - shared Review API service for bound approvals.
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
