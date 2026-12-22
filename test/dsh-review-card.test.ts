import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  REVIEW_CARD_ACTION,
  createReviewCardKind,
  registerReviewCard,
  type ReviewCardContext,
  type ReviewCardScope,
} from '../adapters/dsh/server/review-card.ts';

const proposal = (ids: string[]) => ({
  cardId: 'card-1',
  action: REVIEW_CARD_ACTION,
  turn: 1,
  title: '审阅完成',
  brief: '2 条建议',
  details: { docId: 'doc-1', suggestionIds: ids, summary: '2 处修改' },
});

interface SkillCandidate {
  name: string;
  description: string;
  invocation: { modelInvocable: boolean; userInvocable: boolean };
  provider: string;
  source: string;
  rank: number;
  locator: null;
}

test('the card action accepts only a confirmed revision and exact pending ID payload', async () => {
  const calls: Array<{
    docId: string;
    revision: number;
    suggestionIds: string[];
    operationId: string;
  }> = [];
  const recorded: unknown[] = [];
  const kind = createReviewCardKind({
    space: {
      decideBatch: async (input) => {
        calls.push(input);
        return { results: input.suggestionIds.map((id) => ({ id, status: 'accepted' })) };
      },
    },
    record: (_agent: unknown, decision: unknown) => recorded.push(decision),
  });

  assert.deepEqual(Object.keys(kind.verbs), ['accept-all']);
  const result = await kind.act({}, proposal(['s1', 's2']), 'accept-all', {
    revision: 7,
    suggestionIds: ['s1', 's2'],
  });

  assert.equal(result.status, 'settled');
  const decision = 'decision' in result ? result.decision : undefined;
  assert.ok(decision);
  assert.equal(decision.phase, 'accepted');
  assert.deepEqual(decision.data, { docId: 'doc-1', accepted: 2, failed: 0 });
  assert.equal(calls[0]!.docId, 'doc-1');
  assert.equal(calls[0]!.revision, 7);
  assert.deepEqual(calls[0]!.suggestionIds, ['s1', 's2']);
  assert.equal(typeof calls[0]!.operationId, 'string');
  assert.equal(recorded.length, 1);

  // A retried user action reuses the operation identity instead of deciding twice.
  await kind.act({}, proposal(['s1', 's2']), 'accept-all', {
    revision: 7,
    suggestionIds: ['s1', 's2'],
  });
  assert.equal(calls[1]!.operationId, calls[0]!.operationId);
  assert.equal(recorded.length, 2);
});

test('legacy or malformed card actions are refused without writing or recording', async () => {
  let calls = 0;
  const recorded: unknown[] = [];
  const kind = createReviewCardKind({
    space: {
      decideBatch: async () => {
        calls += 1;
        return [];
      },
    },
    record: (_agent: unknown, decision: unknown) => recorded.push(decision),
  });

  for (const [verb, payload] of [
    ['accept-all', undefined],
    ['accept-all', { revision: 7, suggestionIds: ['s1'], extra: true }],
    ['accept-all', { revision: 7, suggestionIds: [] }],
    ['accept-all', { revision: 7, suggestionIds: ['s1', 'unknown'] }],
    ['accept-all', { revision: -1, suggestionIds: ['s1'] }],
    ['other', { revision: 7, suggestionIds: ['s1'] }],
  ] as const) {
    const result = await kind.act({}, proposal(['s1', 's2']), verb, payload);
    assert.equal(result.status, 'refused');
  }
  assert.equal(calls, 0);
  assert.equal(recorded.length, 0);
});

test('a changed snapshot refuses the action without recording a closed decision', async () => {
  const recorded: unknown[] = [];
  const kind = createReviewCardKind({
    space: {
      decideBatch: async () => {
        throw Object.assign(new Error('changed'), { code: 'VERSION_CONFLICT' });
      },
    },
    record: (_agent: unknown, decision: unknown) => recorded.push(decision),
  });
  const result = await kind.act({}, proposal(['s1', 's2']), 'accept-all', {
    revision: 3,
    suggestionIds: ['s1'],
  });
  assert.equal(result.status, 'refused');
  assert.equal(result.reason, 'changed');
  assert.equal(recorded.length, 0);
});

test('details reject cards without suggestions and extra fields', () => {
  const kind = createReviewCardKind({ space: { decideBatch: async () => [] }, record: () => {} });
  assert.equal(kind.details.safeParse({ docId: 'doc-1', suggestionIds: [] }).success, false);
  assert.equal(
    kind.details.safeParse({ docId: 'doc-1', suggestionIds: ['s'], extra: true }).success,
    false,
  );
  assert.equal(kind.details.safeParse({ docId: 'doc-1', suggestionIds: ['s'] }).success, true);
  assert.deepEqual(kind.dismissal(proposal(['s1'])), { docId: 'doc-1' });
});

test('registration wires the kind and a model-only skill that states the fence', async () => {
  interface SkillProvider {
    list(): Promise<SkillCandidate[]>;
    get(candidate: SkillCandidate): Promise<{ content: string }>;
  }
  const registered: Array<ReturnType<typeof createReviewCardKind>> = [];
  const providers: SkillProvider[] = [];
  const cards = {
    register: (kind: ReturnType<typeof createReviewCardKind>) => {
      registered.push(kind);
      return () => {};
    },
    record: () => {},
    skillProvider: (candidate: Record<string, unknown>, load: () => Promise<unknown>) => {
      const skillCandidate = parseSkillCandidate(candidate);
      return () => ({
        name: skillCandidate.provider,
        list: async () => [skillCandidate],
        get: async () => parseSkillContent(await load()),
      });
    },
  };
  const skills = {
    registerProvider: (create: (options: { signal: AbortSignal }) => SkillProvider) => {
      providers.push(create({ signal: new AbortController().signal }));
      return () => {};
    },
  };
  const scope: ReviewCardScope = {
    actionCards: cards,
    skills,
    effect: (fn: () => void) => {
      fn();
      return () => {};
    },
    inject: (names: ['skills'], cb: (scope: ReviewCardScope) => void) => {
      if (names.includes('skills')) cb(scope);
      return () => {};
    },
  };
  const ctx: ReviewCardContext = {
    inject: (names: ['actionCards'], cb: (scope: ReviewCardScope) => void) => {
      if (names.includes('actionCards')) cb(scope);
      return () => {};
    },
  };

  registerReviewCard(ctx, { space: { decideBatch: async () => [] } });

  const definition = registered[0];
  assert.ok(definition);
  assert.equal(definition.action, REVIEW_CARD_ACTION);
  assert.equal(providers.length, 1);
  const provider = providers[0];
  assert.ok(provider);
  const [candidate] = await provider.list();
  assert.ok(candidate);
  assert.equal(candidate.invocation.modelInvocable, true);
  assert.equal(candidate.invocation.userInvocable, false);
  const content = await provider.get(candidate);
  assert.match(content.content, /```action-card/);
  assert.match(content.content, /cospace-review/);
});

function parseSkillCandidate(value: Record<string, unknown>): SkillCandidate {
  const invocation = value.invocation;
  if (
    typeof value.name !== 'string' ||
    typeof value.description !== 'string' ||
    typeof value.provider !== 'string' ||
    typeof value.source !== 'string' ||
    typeof value.rank !== 'number' ||
    value.locator !== null ||
    typeof invocation !== 'object' ||
    invocation === null ||
    !('modelInvocable' in invocation) ||
    typeof invocation.modelInvocable !== 'boolean' ||
    !('userInvocable' in invocation) ||
    typeof invocation.userInvocable !== 'boolean'
  ) {
    throw new TypeError('Invalid skill candidate');
  }
  return {
    name: value.name,
    description: value.description,
    invocation: {
      modelInvocable: invocation.modelInvocable,
      userInvocable: invocation.userInvocable,
    },
    provider: value.provider,
    source: value.source,
    rank: value.rank,
    locator: null,
  };
}

function parseSkillContent(value: unknown): { content: string } {
  if (
    typeof value !== 'object' ||
    value === null ||
    !('content' in value) ||
    typeof value.content !== 'string'
  ) {
    throw new TypeError('Invalid skill content');
  }
  return { content: value.content };
}
