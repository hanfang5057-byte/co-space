import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  REVIEW_API_METHODS,
  createReviewApi,
  validateReviewChangeEvent,
} from '../packages/adapter-contract/src/index.ts';

test('the shared Review API validates operation names before crossing a host boundary', async () => {
  const calls: unknown[][] = [];
  const api = createReviewApi({
    request: (async (...args: unknown[]) => {
      calls.push(args);
      return { ok: true };
    }) as never,
  });
  assert.equal(api.version, 1);
  assert.deepEqual(
    await api.request('decide', {
      docId: 'd',
      suggestionId: 's',
      decision: 'accept',
      operationId: 'op-1',
    }),
    { ok: true },
  );
  assert.deepEqual(calls, [
    [
      'decide',
      { docId: 'd', suggestionId: 's', decision: 'accept', operationId: 'op-1' },
      undefined,
    ],
  ]);
  await assert.rejects(api.request('acceptSuggestion' as never, {} as never), {
    code: 'METHOD_NOT_FOUND',
    faultDomain: 'edge',
  });
  await assert.rejects(api.request('readDocument', null as never), {
    code: 'INVALID_INPUT',
    faultDomain: 'edge',
  });
  await assert.rejects(
    createReviewApi({ request: (async () => ({ wrong: true })) as never }).request(
      'getTreeSnapshot',
      {},
    ),
    { code: 'INVALID_RESPONSE', faultDomain: 'edge' },
  );
  assert.ok(REVIEW_API_METHODS.includes('getTreeSnapshot'));
});

test('Review API argument and response contracts reject drift in required fields', async () => {
  const api = createReviewApi({
    request: (async (method: string) =>
      method === 'getTreeSnapshot' ? { documents: [], nodes: [], treeRevision: 0 } : []) as never,
  });
  await assert.rejects(api.request('createDocument', { title: 'Untitled' } as never), {
    code: 'INVALID_INPUT',
  });
  await assert.rejects(
    api.request('decide', {
      docId: 'd',
      suggestionId: 's',
      decision: 'accept',
      operationId: 'o',
      extra: true,
    } as never),
    { code: 'INVALID_INPUT' },
  );
  assert.deepEqual(await api.request('getTreeSnapshot', {}), {
    documents: [],
    nodes: [],
    treeRevision: 0,
  });
});

test('the shared Review API forwards only validated document and tree events', () => {
  const receiver: {
    current:
      | ((event: import('../packages/adapter-contract/src/index.ts').ReviewChangeEvent) => void)
      | null;
  } = { current: null };
  const events: unknown[] = [];
  const api = createReviewApi({
    request: (async () => null) as never,
    subscribeChanges: (listener) => {
      receiver.current = listener;
      return () => {
        receiver.current = null;
      };
    },
  });
  const subscribe = api.subscribeChanges;
  assert.ok(subscribe);
  const stop = subscribe((event) => events.push(event));
  const emit = receiver.current;
  assert.ok(emit);
  emit({
    type: 'changed',
    documentId: 'doc-1',
    revision: 4,
    cursor: 8,
  });
  emit({ type: 'tree.changed', treeRevision: 3 });
  assert.deepEqual(events, [
    { type: 'changed', documentId: 'doc-1', revision: 4, cursor: 8 },
    { type: 'tree.changed', treeRevision: 3 },
  ]);
  assert.equal(
    validateReviewChangeEvent({ type: 'reset', cursor: 0, runtimeId: 'runtime' })?.type,
    'reset',
  );
  assert.equal(
    validateReviewChangeEvent({ type: 'changed', documentId: 'doc-1', deleted: 'yes' }),
    null,
  );
  stop();
  assert.equal(receiver.current, null);
});
