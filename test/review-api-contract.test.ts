import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  REVIEW_API_METHODS,
  REVIEW_CHANGE_EVENT_TYPES,
  createReviewApi,
  validateReviewApiArgs,
  validateReviewApiResult,
  validateReviewChangeEvent,
} from '../packages/adapter-contract/src/index.ts';

test('the shared Review API validates operation names before crossing a host boundary', async () => {
  const calls: unknown[][] = [];
  const api = createReviewApi({
    request: (async (...args: unknown[]) => {
      calls.push(args);
      return args[0] === 'decide' ? { id: 'd', status: 'accepted', version: 1 } : { ok: true };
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
    { id: 'd', status: 'accepted', version: 1 },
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

test('createComment accepts an omitted operationId and validates its nested anchor', async () => {
  const api = createReviewApi({
    request: (async (method: string, args: Record<string, unknown>) => {
      if (method === 'createComment')
        return {
          id: 'comment-1',
          docId: args.docId,
          quote: args.quote,
          body: args.body,
          anchor: args.anchor,
          status: 'pending',
        };
      return null;
    }) as never,
  });
  const created = await api.request('createComment', {
    docId: 'doc-1',
    quote: 'text',
    body: 'note',
    anchor: { from: 0, to: 4, version: 0 },
  });
  assert.equal(created.id, 'comment-1');
  await assert.rejects(
    api.request('createComment', {
      docId: 'doc-1',
      quote: 'text',
      body: 'note',
      anchor: { from: '0', to: 4, version: 0 },
    } as never),
    { code: 'INVALID_INPUT' },
  );
  assert.throws(
    () =>
      validateReviewApiArgs('createComment', {
        docId: 'doc-1',
        quote: 'text',
        body: 'note',
        anchor: { from: 0, to: 4, version: 0, extra: true },
      }),
    { code: 'INVALID_INPUT' },
  );
});

test('readDocument recursively rejects malformed suggestions and comments', () => {
  const valid = {
    id: 'doc-1',
    title: 'Document',
    content: 'body',
    version: 0,
    suggestions: [],
    comments: [],
  };
  assert.deepEqual(validateReviewApiResult('readDocument', valid), valid);
  for (const malformed of [
    { ...valid, suggestions: [null] },
    { ...valid, comments: [123] },
    {
      ...valid,
      suggestions: [{ id: 's-1', status: 'invented', from: 0, to: 1 }],
    },
    {
      ...valid,
      comments: [{ id: 'c-1', body: 'note', status: 'pending', anchor: { from: 0 } }],
    },
  ]) {
    assert.throws(() => validateReviewApiResult('readDocument', malformed), {
      code: 'INVALID_RESPONSE',
    });
  }
});

test('requests and responses validate every nested field before returning schema output', () => {
  assert.throws(
    () =>
      validateReviewApiArgs('createFolder', {
        name: 'File',
        baseTreeRevision: 0,
        operationId: 'op-1',
        schema: {},
      }),
    { code: 'INVALID_INPUT' },
  );
  assert.throws(() => validateReviewApiArgs('createDocument', { operationId: 'op-1' }), {
    code: 'INVALID_INPUT',
  });
  assert.throws(
    () =>
      validateReviewApiArgs('createDocument', {
        title: 'Title',
        content: 'body',
        operationId: 'op-1',
      }),
    { code: 'INVALID_INPUT' },
  );
  assert.throws(
    () =>
      validateReviewApiArgs('decide', {
        docId: 'd',
        suggestionId: 's',
        decision: 'maybe',
        operationId: 'o',
      }),
    { code: 'INVALID_INPUT' },
  );
  const parsed = validateReviewApiResult('listSpaces', [
    { id: 'personal', name: 'Space', ignored: { nested: true } },
  ]);
  assert.deepEqual(parsed, [{ id: 'personal', name: 'Space' }]);
  assert.equal('ignored' in parsed[0]!, false);
});

test('response normalisation preserves legacy optional fields and strips unknown extensions', () => {
  const document = validateReviewApiResult('readDocument', {
    id: 'doc-1',
    title: 'Document',
    content: 'body',
    version: 0,
    suggestions: [],
    // Older hosts could omit comment body/anchor; both remain valid and known.
    comments: [
      {
        id: 'comment-legacy',
        status: 'pending',
        futureField: { ignored: true },
      },
    ],
    futureDocumentField: { ignored: true },
  });
  assert.ok(document);
  assert.deepEqual(document.comments, [{ id: 'comment-legacy', status: 'pending' }]);
  assert.equal('futureDocumentField' in document, false);
  assert.equal('futureField' in document.comments[0]!, false);

  assert.deepEqual(
    validateReviewApiResult('readCollaboration', {
      global: { content: 'Legacy instructions', version: 2 },
      document: null,
    }),
    {
      global: { content: 'Legacy instructions', version: 2 },
      document: null,
    },
  );
});

test('change events validate nested arrays, bounds, and per-type required fields', () => {
  assert.deepEqual([...REVIEW_CHANGE_EVENT_TYPES], ['ready', 'reset', 'changed', 'tree.changed']);
  assert.deepEqual(
    validateReviewChangeEvent({
      type: 'changed',
      documentId: 'doc-1',
      revision: 2,
      kinds: ['document.changed'],
      deleted: false,
      runtimeId: 'runtime',
    }),
    {
      type: 'changed',
      documentId: 'doc-1',
      revision: 2,
      kinds: ['document.changed'],
      deleted: false,
      runtimeId: 'runtime',
    },
  );
  for (const invalid of [
    { type: 'changed', documentId: '' },
    { type: 'changed', documentId: 'doc-1', kinds: [123] },
    { type: 'changed', documentId: 'doc-1', kinds: Array.from({ length: 17 }, () => 'k') },
    { type: 'tree.changed', treeRevision: -1 },
    { type: 'tree.changed', treeRevision: 1.5 },
    { type: 'reset', runtimeId: 'x'.repeat(129) },
    { type: 'unknown' },
  ])
    assert.equal(validateReviewChangeEvent(invalid), null);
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
