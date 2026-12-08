import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cardMeta,
  toolArgs,
  toolCardModel,
  toolResultPayload,
} from '../adapters/dsh/client/tool-view-model.ts';

const textBlock = (value: unknown) => [{ type: 'text', text: JSON.stringify(value) }];

test('a document read card keeps the title, version and pending count', () => {
  const payload = {
    id: 'doc-1',
    title: ' 周报 ',
    version: 7,
    suggestions: [{ status: 'pending' }, { status: 'accepted' }, { status: 'conflicted' }],
    comments: [{}, {}],
  };
  const model = toolCardModel('space_document_read', {
    argsRaw: '{"docId":"doc-1"}',
    content: textBlock(payload),
  });
  assert.deepEqual(model, {
    kind: 'document',
    titleKey: 'tool.read.title',
    docId: 'doc-1',
    title: '周报',
    version: 7,
    pending: 2,
    comments: 2,
  });
});

test('a suggestion card renders the call arguments as a diff', () => {
  const model = toolCardModel('space_suggest', {
    argsRaw: JSON.stringify({ docId: 'doc-1', expected: 'old', replacement: 'new' }),
    content: textBlock({ id: 'sug-1' }),
  });
  assert.deepEqual(model, {
    kind: 'suggestion',
    titleKey: 'tool.suggest.title',
    docId: 'doc-1',
    expected: 'old',
    replacement: 'new',
    suggestionId: 'sug-1',
  });
});

test('a suggestion list card counts only open suggestions and keeps the version', () => {
  const model = toolCardModel('space_suggestion_list', {
    argsRaw: '{"docId":"doc-1"}',
    content: textBlock({
      id: 'doc-1',
      version: 4,
      suggestions: [{ status: 'pending' }, { status: 'rejected' }],
    }),
  });
  assert.ok(model);
  assert.equal(model.version, 4);
  assert.equal(model.pending, 1);
  assert.equal(model.total, 2);
});

test('a card without a numeric version reports null so the row hides it', () => {
  const model = toolCardModel('space_suggestion_list', {
    argsRaw: '{"docId":"doc-1"}',
    content: textBlock({ suggestions: [] }),
  });
  assert.ok(model);
  assert.equal(model.version, null);
  assert.notEqual(model.version, undefined);
});

test('unreadable data falls back without throwing', () => {
  assert.equal(toolArgs('{'), null);
  assert.deepEqual(toolArgs('[]'), null);
  assert.equal(toolResultPayload([{ type: 'text', text: 'not json' }]), null);
  assert.equal(toolResultPayload(null), null);
  assert.equal(toolCardModel('other_tool', {}), null);
  // A partial argument stream still renders the title-only card.
  const model = toolCardModel('space_document_read', { argsRaw: '{"doc' });
  assert.ok(model);
  assert.equal(model.titleKey, 'tool.read.title');
  assert.equal(model.docId, null);
});

test('a failed call shows a failure title instead of document fields', () => {
  const model = toolCardModel('space_document_read', { argsRaw: '{}', isError: true });
  assert.deepEqual(model, { kind: 'document', titleKey: 'tool.read.failed', failed: true });
});

test('meta chips never fill a placeholder with an undefined value', () => {
  const payloads: Array<[string, { argsRaw: string; content?: unknown[]; isError?: boolean }]> = [
    [
      'space_document_read',
      {
        argsRaw: '{"docId":"doc-1"}',
        content: textBlock({
          id: 'doc-1',
          title: 'T',
          version: 6,
          suggestions: [{ status: 'pending' }],
          comments: [{}, {}],
        }),
      },
    ],
    [
      'space_suggestion_list',
      {
        argsRaw: '{"docId":"doc-1"}',
        content: textBlock({ id: 'doc-1', version: 6, suggestions: [{ status: 'accepted' }] }),
      },
    ],
    // A kind that carries no numeric field at all must not invent one.
    [
      'space_suggest',
      {
        argsRaw: '{"docId":"doc-1","expected":"a","replacement":"b"}',
        content: textBlock({ id: 'sug-1' }),
      },
    ],
    // An unreadable result leaves every count unknown.
    ['space_document_read', { argsRaw: '{', content: [] }],
    ['space_document_read', { argsRaw: '{}', isError: true }],
  ];
  for (const [tool, data] of payloads) {
    const model = toolCardModel(tool, data);
    assert.ok(model);
    for (const { key, vars } of cardMeta(model)) {
      for (const value of Object.values(vars)) {
        assert.equal(typeof value, 'number', `${tool} ${key} must carry a number`);
        assert.ok(Number.isFinite(value), `${tool} ${key} must be finite`);
        // A `{placeholder}` template stringifies its argument, so any value that
        // reaches it becomes literal text in the card.
        assert.notEqual(String(value), 'undefined', `${tool} ${key}`);
      }
    }
  }
});

test('a card with nothing to report renders no meta row', () => {
  const model = toolCardModel('space_suggest', {
    argsRaw: '{"docId":"doc-1","expected":"a","replacement":"b"}',
    content: textBlock({ id: 'sug-1' }),
  });
  assert.deepEqual(cardMeta(model), []);
});

test('a failed card never renders meta chips', () => {
  const model = toolCardModel('space_document_read', { argsRaw: '{}', isError: true });
  assert.deepEqual(cardMeta(model), []);
});

test('a range read uses the requested id when the payload omits it', () => {
  const model = toolCardModel('space_document_read', {
    argsRaw: JSON.stringify({ id: 'doc-1', from: 0, to: 5 }),
    content: textBlock({ docId: 'doc-1', version: 1, from: 0, to: 5, content: 'hello' }),
  });
  assert.ok(model);
  assert.equal(model.kind, 'document');
  assert.equal(model.docId, 'doc-1');
  assert.equal(model.version, 1);
});

test('a created document renders the large card with its title and preview', () => {
  const model = toolCardModel('space_document_create', {
    argsRaw: JSON.stringify({ text: '# 标题\n\n正文' }),
    content: textBlock({
      id: 'doc-1',
      title: '标题',
      version: 0,
      content: '# 标题\n\n正文',
    }),
  });
  assert.deepEqual(model, {
    kind: 'document-create',
    size: 'large',
    titleKey: 'tool.create.doneTitle',
    docId: 'doc-1',
    title: '标题',
    version: 0,
    preview: '正文',
  });
});

test('a creation in progress previews the incoming markdown', () => {
  const model = toolCardModel('space_document_create', {
    argsRaw: JSON.stringify({ text: '草稿内容' }),
  });
  assert.ok(model);
  assert.equal(model.kind, 'document-create');
  assert.equal(model.size, 'large');
  assert.equal(model.titleKey, 'tool.create.title');
  assert.equal(model.docId, null);
  assert.equal(model.version, null);
  assert.equal(model.preview, '草稿内容');
});

test('a batch card counts every submitted suggestion and lists its changes', () => {
  const model = toolCardModel('space_suggest_batch', {
    argsRaw: JSON.stringify({ docId: 'doc-1', baseVersion: 4, suggestions: [] }),
    content: textBlock({
      docId: 'doc-1',
      baseVersion: 4,
      results: [
        {
          success: true,
          suggestion: { id: 's1', expected: 'a', replacement: 'b', explanation: 'why' },
        },
        { success: true, suggestion: { id: 's2', expected: 'c', replacement: 'd' } },
      ],
    }),
  });
  assert.ok(model);
  assert.equal(model.kind, 'suggestion-batch');
  assert.equal(model.size, 'large');
  assert.equal(model.count, 2);
  assert.equal(model.version, 4);
  assert.deepEqual(model.changes, [
    { expected: 'a', replacement: 'b', explanation: 'why' },
    { expected: 'c', replacement: 'd', explanation: null },
  ]);
});

test('a comment list card counts open comments and keeps the first two', () => {
  const model = toolCardModel('space_comment_list', {
    argsRaw: JSON.stringify({ docId: 'doc-1' }),
    content: textBlock({
      docId: 'doc-1',
      version: 2,
      total: 7,
      pending: 4,
      items: [
        { id: 'c1', quote: 'q1', body: 'b1', status: 'pending' },
        { id: 'c2', quote: 'q2', body: 'b2', status: 'sent' },
        { id: 'c3', quote: 'q3', body: 'b3', status: 'pending' },
      ],
    }),
  });
  assert.ok(model);
  assert.equal(model.kind, 'comment-list');
  assert.equal(model.size, 'large');
  assert.equal(model.count, 7);
  assert.equal(model.pending, 4);
  assert.deepEqual(model.quotes, [
    { quote: 'q1', body: 'b1' },
    { quote: 'q2', body: 'b2' },
  ]);
});

test('a failed creation falls back to the compact failure row', () => {
  const model = toolCardModel('space_document_create', { argsRaw: '{}', isError: true });
  assert.deepEqual(model, {
    kind: 'document-create',
    titleKey: 'tool.create.failed',
    failed: true,
  });
});
