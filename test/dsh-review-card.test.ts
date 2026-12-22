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

test('accepting a card decides every listed suggestion with a replayable id', async () => {
  const calls: Array<Array<{ operationId: string }>> = [];
  const recorded: unknown[] = [];
  const kind = createReviewCardKind({
    space: {
      decideBatch: async (decisions: Array<{ operationId: string }>) => {
        calls.push(decisions);
        return [];
      },
    },
    record: (_agent: unknown, decision: unknown) => recorded.push(decision),
  });

  const result = await kind.act({}, proposal(['s1', 's2']));

  assert.equal(result.status, 'settled');
  assert.equal(result.decision.phase, 'accepted');
  assert.deepEqual(result.decision.data, { docId: 'doc-1', accepted: 2, failed: 0 });
  assert.deepEqual(
    calls[0]!.map((call) => call.operationId),
    ['cospace-review:card-1:s1', 'cospace-review:card-1:s2'],
  );
  // A retried action replays the same operation; it never decides twice.
  await kind.act({}, proposal(['s1']));
  assert.equal(calls[1]![0]!.operationId, 'cospace-review:card-1:s1');
  assert.equal(recorded.length, 2);
});

test('a stale card accepts only suggestions that are still pending now', async () => {
  const calls: Array<Array<{ suggestionId: string | number }>> = [];
  const kind = createReviewCardKind({
    space: {
      readDocument: async () => ({
        suggestions: [
          { id: 's3', status: 'pending' },
          { id: 's4', status: 'pending' },
          { id: 's5', status: 'conflicted' },
        ],
      }),
      decideBatch: async (decisions) => {
        calls.push(decisions);
        return decisions.map((item) => ({ id: item.suggestionId, status: 'accepted' }));
      },
    },
    record: () => {},
  });

  const result = await kind.act({}, proposal(['s1', 's2', 's3', 's4', 's5']));
  assert.equal(calls.length, 1);
  assert.deepEqual(
    calls[0]!.map((item) => item.suggestionId),
    ['s3', 's4'],
  );
  assert.equal(result.decision.phase, 'accepted');
  assert.deepEqual(result.decision.data, { docId: 'doc-1', accepted: 2, failed: 0 });
});

test('a card with nothing still pending never calls decideBatch', async () => {
  let calls = 0;
  const kind = createReviewCardKind({
    space: {
      readDocument: async () => ({
        suggestions: [{ id: 's1', status: 'conflicted' }],
      }),
      decideBatch: async () => {
        calls += 1;
        return [];
      },
    },
    record: () => {},
  });
  const result = await kind.act({}, proposal(['s1', 's2']));
  assert.equal(calls, 0);
  assert.equal(result.decision.phase, 'failed');
  assert.equal(result.decision.data.accepted, 0);
});

test('a card that cannot verify the document refuses to accept anything', async () => {
  let calls = 0;
  const kind = createReviewCardKind({
    space: {
      readDocument: async () => {
        throw Object.assign(new Error('offline'), { code: 'REQUEST_FAILED' });
      },
      decideBatch: async () => {
        calls += 1;
        return [];
      },
    },
    record: () => {},
  });
  const result = await kind.act({}, proposal(['s1', 's2']));
  assert.equal(calls, 0);
  assert.equal(result.decision.phase, 'failed');
  assert.deepEqual(result.decision.data, { docId: 'doc-1', accepted: 0, failed: 2 });
});

test('a refused card rolls back all decisions instead of partially accepting', async () => {
  const recorded: unknown[] = [];
  const kind = createReviewCardKind({
    space: {
      decideBatch: async () => {
        throw Object.assign(new Error('conflict'), { code: 'OVERLAPPING_SUGGESTION' });
      },
    },
    record: (_agent: unknown, decision: unknown) => recorded.push(decision),
  });

  const result = await kind.act({}, proposal(['ok', 'conflicted']));

  assert.equal(result.decision.phase, 'failed');
  assert.deepEqual(result.decision.data, { docId: 'doc-1', accepted: 0, failed: 2 });
  assert.equal(recorded.length, 1);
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
