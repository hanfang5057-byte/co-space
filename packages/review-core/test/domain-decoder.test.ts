import assert from 'node:assert/strict';
import test from 'node:test';
import {
  ReviewDomainDecodeError,
  decodeCanonicalReviewDocument,
  decodeCanonicalReviewTreeNode,
  decodeCommentSendState,
  decodeReviewComment,
  decodeReviewDocument,
  decodeReviewTreeNode,
  decodeSuggestion,
  tryDecodeReviewDocument,
} from '../index.ts';

const suggestion = {
  id: 'suggestion-1',
  status: 'pending',
  baseVersion: 0,
  from: 0,
  to: 3,
  expected: 'abc',
  replacement: 'xyz',
  order: 1,
};
const anchor = { from: 0, to: 3, version: 0 };
const pendingProcessing = {
  status: 'pending',
  suggestionIds: [],
  reason: null,
  operationId: null,
  updatedAt: null,
};
const comment = {
  id: 'comment-1',
  docId: 'doc-1',
  quote: 'abc',
  body: 'Please change this',
  status: 'pending',
  anchor,
  contextBefore: '',
  contextAfter: 'def',
  processing: pendingProcessing,
  createdAt: '2026-01-01T00:00:00.000Z',
};
const document = {
  id: 'doc-1',
  title: 'Doc',
  content: 'abcdef',
  version: 0,
  revision: 0,
  suggestions: [suggestion],
  comments: [comment],
  parentId: null,
  sortOrder: 0,
  createdAt: null,
  updatedAt: null,
};
const sendSummary = {
  id: comment.id,
  docId: document.id,
  quote: comment.quote,
  body: comment.body,
  anchor,
  stale: false,
};
const context = {
  documentId: document.id,
  content: document.content,
  version: document.version,
  suggestionIds: new Set([suggestion.id]),
};

const decodePath = (path: string) => (error: unknown) => {
  assert.ok(error instanceof ReviewDomainDecodeError);
  assert.equal(error.code, 'UNSUPPORTED_SCHEMA');
  assert.equal(error.faultDomain, 'core');
  assert.equal(error.path, path);
  return true;
};

test('the shared document decoder returns canonical objects and is idempotent', () => {
  const parsed = decodeReviewDocument(document);
  assert.deepEqual(parsed, document);
  assert.deepEqual(decodeReviewDocument(parsed), parsed);
  assert.equal(JSON.stringify(decodeReviewDocument(parsed)), JSON.stringify(parsed));
  assert.equal(parsed.comments[0]?.body, 'Please change this');
  assert.equal(parsed.comments[0]?.anchor.version, 0);
  assert.equal(decodeReviewDocument({ ...document, parentId: '' }).parentId, null);
  const withoutVersion = { ...document };
  delete (withoutVersion as { version?: number }).version;
  assert.equal(decodeReviewDocument(withoutVersion).version, document.revision);
});

test('the document decoder rejects wrong types, unknown enums and missing nested fields', () => {
  assert.throws(() => decodeReviewDocument(null), decodePath('document'));
  assert.throws(
    () => decodeReviewDocument({ ...document, content: 7 }),
    decodePath('document.content'),
  );
  assert.throws(
    () => decodeReviewDocument({ ...document, suggestions: [suggestion, null] }),
    decodePath('document.suggestions[1]'),
  );
  assert.throws(
    () =>
      decodeReviewDocument({
        ...document,
        suggestions: [{ ...suggestion, status: 'maybe' }],
      }),
    decodePath('document.suggestions[0].status'),
  );
  assert.throws(
    () =>
      decodeReviewDocument({
        ...document,
        comments: [{ ...comment, anchor: { from: 0, to: 3 } }],
      }),
    decodePath('document.comments[0].anchor.version'),
  );
  assert.throws(
    () => decodeReviewDocument({ ...document, comments: [{ ...comment, body: 4 }] }),
    decodePath('document.comments[0].body'),
  );
  assert.throws(
    () =>
      decodeReviewDocument({
        ...document,
        comments: [{ ...comment, status: 'unknown-status' }],
      }),
    decodePath('document.comments[0].status'),
  );
  assert.throws(
    () => decodeReviewDocument({ ...document, comments: [{ ...comment, docId: 'other' }] }),
    decodePath('document.comments[0].docId'),
  );
  assert.throws(
    () => decodeReviewDocument({ ...document, unexpected: true }),
    decodePath('document.unexpected'),
  );
  assert.throws(
    () =>
      decodeReviewDocument({
        ...document,
        comments: [
          {
            ...comment,
            status: 'processed',
            processing: {
              status: 'processed',
              suggestionIds: ['missing'],
              reason: null,
              operationId: null,
              updatedAt: null,
            },
          },
        ],
      }),
    decodePath('document.comments[0].processing.suggestionIds'),
  );
  assert.throws(
    () =>
      decodeReviewDocument({
        ...document,
        comments: [
          {
            ...comment,
            processing: { ...pendingProcessing, suggestionIds: ['suggestion-1'] },
          },
        ],
      }),
    decodePath('document.comments[0].processing'),
  );
  assert.throws(
    () => decodeReviewDocument({ ...document, comments: [comment, comment] }),
    decodePath('document.comments'),
  );
  assert.throws(
    () => decodeReviewDocument({ ...document, suggestions: [suggestion, suggestion] }),
    decodePath('document.suggestions'),
  );
});

test('the decoder accepts only consistent historical aliases and rejects conflicts', () => {
  const legacy = {
    ...comment,
    text: comment.body,
    from: anchor.from,
    to: anchor.to,
    docVersion: anchor.version,
    contextBefore: undefined,
    contextAfter: undefined,
    context_before: '',
    context_after: 'def',
    suggestionIds: [],
  };
  const parsed = decodeReviewDocument({ ...document, comments: [legacy] });
  const normalized = parsed.comments[0]!;
  assert.equal(normalized.body, legacy.body);
  assert.deepEqual(normalized.anchor, anchor);
  assert.equal(normalized.contextBefore, '');
  assert.equal(normalized.contextAfter, 'def');
  assert.equal('text' in normalized, false);
  assert.equal('context_before' in normalized, false);
  assert.deepEqual(decodeReviewDocument(parsed), parsed);

  for (const [field, conflict, path] of [
    ['text', 'Different body', 'document.comments[0].text'],
    ['from', anchor.from + 1, 'document.comments[0].from'],
    ['docVersion', anchor.version + 1, 'document.comments[0].docVersion'],
    ['context_before', 'different', 'document.comments[0].context_before'],
    ['context_after', 'different', 'document.comments[0].context_after'],
    ['suggestionIds', [suggestion.id], 'document.comments[0].processing'],
  ] as const) {
    const base =
      field === 'context_before'
        ? { ...legacy, contextBefore: '' }
        : field === 'context_after'
          ? { ...legacy, contextAfter: 'def' }
          : legacy;
    assert.throws(
      () =>
        decodeReviewDocument({
          ...document,
          comments: [{ ...base, [field]: conflict }],
        }),
      decodePath(path),
    );
  }
});

test('historical top-level suggestion links normalize into processing ownership', () => {
  const legacy = {
    ...comment,
    status: 'processed',
    processing: {
      status: 'processed',
      suggestions: [{ id: suggestion.id, status: 'pending' }],
      reason: null,
      operationId: 'process-1',
      updatedAt: 'now',
    },
    suggestionIds: [suggestion.id],
  };
  const parsed = decodeReviewDocument({ ...document, comments: [legacy] });
  const normalized = parsed.comments[0]!;
  assert.deepEqual(normalized.processing.suggestionIds, [suggestion.id]);
  assert.equal('suggestionIds' in normalized, false);
  assert.equal('suggestions' in normalized.processing, false);
  assert.deepEqual(decodeReviewDocument(parsed), parsed);
});

test('comment decoder preserves text and does not silently choose a conflicting alias', () => {
  const viaText = decodeReviewComment(
    {
      id: comment.id,
      quote: comment.quote,
      text: '  User-authored text  ',
      status: 'pending',
      anchor,
      contextBefore: comment.contextBefore,
      contextAfter: comment.contextAfter,
      processing: pendingProcessing,
    },
    context,
  );
  assert.equal(viaText.body, '  User-authored text  ');
  assert.equal(viaText.docId, document.id);
  assert.throws(
    () =>
      decodeReviewComment(
        {
          ...comment,
          text: 'Different body',
        },
        context,
      ),
    decodePath('comment.text'),
  );
  assert.throws(
    () =>
      decodeReviewComment(
        {
          ...comment,
          context_before: 'different',
        },
        context,
      ),
    decodePath('comment.context_before'),
  );
});

test('send states require the information owned by each delivery outcome', () => {
  const sending = {
    status: 'sending',
    operationId: 'send-1',
    sessionId: 'session-1',
    commentIds: [comment.id],
    comments: [sendSummary],
    error: null,
  };
  assert.deepEqual(decodeCommentSendState(sending, context, comment.id), sending);
  assert.deepEqual(decodeCommentSendState({ ...sending, status: 'sent' }, context, comment.id), {
    ...sending,
    status: 'sent',
  });
  assert.deepEqual(
    decodeCommentSendState({ ...sending, status: 'failed', error: 'network' }, context, comment.id),
    { ...sending, status: 'failed', error: 'network' },
  );
  assert.deepEqual(
    decodeCommentSendState(
      { ...sending, status: 'unknown', sessionId: null, error: 'interrupted' },
      context,
      comment.id,
    ),
    { ...sending, status: 'unknown', sessionId: null, error: 'interrupted' },
  );
  for (const status of ['sending', 'sent', 'failed'] as const) {
    assert.throws(
      () =>
        decodeCommentSendState(
          { ...sending, status, sessionId: null, error: null },
          context,
          comment.id,
        ),
      decodePath('send.sessionId'),
    );
  }
  assert.throws(
    () => decodeCommentSendState({ ...sending, operationId: '' }, context, comment.id),
    decodePath('send.operationId'),
  );
  assert.throws(
    () => decodeCommentSendState({ ...sending, commentIds: [] }, context, comment.id),
    decodePath('send.commentIds'),
  );
  assert.throws(
    () => decodeCommentSendState({ ...sending, comments: [] }, context, comment.id),
    decodePath('send.comments'),
  );
  assert.throws(
    () =>
      decodeCommentSendState(
        { ...sending, comments: [{ ...sendSummary, docId: 'other-document' }] },
        context,
        comment.id,
      ),
    decodePath('send.comments[0].docId'),
  );
  assert.throws(
    () =>
      decodeCommentSendState({ ...sending, status: 'sent', error: 'late' }, context, comment.id),
    decodePath('send.error'),
  );
  assert.throws(
    () => decodeCommentSendState({ ...sending, status: 'pending' }, context, comment.id),
    decodePath('send.status'),
  );
});

test('lifecycle, delivery and processing dimensions reject contradictory combinations', () => {
  const sending = {
    status: 'sending',
    operationId: 'send-1',
    sessionId: 'session-1',
    commentIds: [comment.id],
    comments: [sendSummary],
    error: null,
  };
  assert.throws(
    () =>
      decodeReviewDocument({
        ...document,
        comments: [{ ...comment, status: 'sending' }],
      }),
    decodePath('document.comments[0].send'),
  );
  assert.throws(
    () =>
      decodeReviewDocument({
        ...document,
        comments: [{ ...comment, status: 'failed', send: { ...sending, status: 'sending' } }],
      }),
    decodePath('document.comments[0].send'),
  );
  assert.throws(
    () =>
      decodeReviewDocument({
        ...document,
        comments: [
          {
            ...comment,
            status: 'processed',
            send: { ...sending, status: 'sent' },
          },
        ],
      }),
    decodePath('document.comments[0].processing'),
  );
  assert.throws(
    () =>
      decodeReviewDocument({
        ...document,
        comments: [
          {
            ...comment,
            processing: {
              status: 'processed',
              suggestionIds: [],
              reason: null,
              operationId: null,
              updatedAt: null,
            },
          },
        ],
      }),
    decodePath('document.comments[0].processing'),
  );
  const sentThenProcessed = decodeReviewDocument({
    ...document,
    comments: [
      {
        ...comment,
        status: 'processed',
        send: { ...sending, status: 'sent' },
        processing: {
          status: 'processed',
          suggestionIds: [suggestion.id],
          reason: null,
          operationId: 'processed-1',
          updatedAt: 'now',
        },
      },
    ],
  });
  assert.equal(sentThenProcessed.comments[0]?.send?.status, 'sent');
  assert.equal(sentThenProcessed.comments[0]?.processing.status, 'processed');
});

test('processed comments retain every resolved delivery outcome as independent history', () => {
  const sendBase = {
    operationId: 'send-1',
    sessionId: 'session-1',
    commentIds: [comment.id],
    comments: [sendSummary],
  };
  for (const [status, error] of [
    ['sent', null],
    ['failed', 'delivery failed'],
    ['unknown', 'delivery unknown'],
  ] as const) {
    const parsed = decodeReviewDocument({
      ...document,
      comments: [
        {
          ...comment,
          status: 'processed',
          processing: {
            status: 'processed',
            suggestionIds: [suggestion.id],
            reason: null,
            operationId: 'processed-1',
            updatedAt: 'now',
          },
          send: { ...sendBase, status, error },
        },
      ],
    });
    assert.equal(parsed.comments[0]?.status, 'processed');
    assert.equal(parsed.comments[0]?.send?.status, status);
    assert.equal(parsed.comments[0]?.processing.status, 'processed');
  }
});

test('historical requestId without a send record becomes an explicit recovery state', () => {
  const parsed = decodeReviewDocument({
    ...document,
    comments: [{ ...comment, status: 'sending', requestId: 'legacy-send' }],
  }).comments[0]!;
  assert.equal(parsed.status, 'unknown');
  assert.deepEqual(parsed.send, {
    status: 'unknown',
    operationId: 'legacy-send',
    sessionId: null,
    commentIds: [comment.id],
    comments: [sendSummary],
    error: null,
  });
  assert.deepEqual(decodeReviewDocument({ ...document, comments: [parsed] }).comments[0], parsed);
});

test('canonical validation preserves explicit empty context instead of historical inference', () => {
  const explicitEmpty = {
    ...document,
    comments: [{ ...comment, contextBefore: '', contextAfter: '' }],
  };
  const parsed = decodeCanonicalReviewDocument(explicitEmpty);
  assert.equal(parsed.comments[0]?.contextBefore, '');
  assert.equal(parsed.comments[0]?.contextAfter, '');
  assert.deepEqual(decodeCanonicalReviewDocument(parsed), parsed);
  assert.equal(decodeReviewDocument(explicitEmpty).comments[0]?.contextAfter, '');

  const withoutContext = {
    ...document,
    comments: [{ ...comment, contextBefore: undefined, contextAfter: undefined }],
  };
  const historical = decodeReviewDocument(withoutContext);
  assert.equal(historical.comments[0]?.contextBefore, '');
  assert.equal(historical.comments[0]?.contextAfter, 'def');
  assert.throws(
    () =>
      decodeCanonicalReviewDocument({
        ...explicitEmpty,
        comments: [{ ...comment, contextAfter: undefined }],
      }),
    decodePath('document.comments[0].contextAfter'),
  );
});

test('both decoder modes keep revisions in the safe integer range', () => {
  assert.equal(
    decodeReviewDocument({ ...document, revision: Number.MAX_SAFE_INTEGER }).revision,
    Number.MAX_SAFE_INTEGER,
  );
  assert.equal(
    decodeCanonicalReviewDocument({ ...document, revision: Number.MAX_SAFE_INTEGER }).revision,
    Number.MAX_SAFE_INTEGER,
  );
  for (const revision of [Number.MAX_SAFE_INTEGER + 1, -1, 1.5, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () => decodeReviewDocument({ ...document, revision }),
      decodePath('document.revision'),
    );
    assert.throws(
      () => decodeCanonicalReviewDocument({ ...document, revision }),
      decodePath('document.revision'),
    );
  }
});

test('canonical decoding applies only the documented optional document-field defaults', () => {
  const minimal = { ...document } as Record<string, unknown>;
  delete minimal.revision;
  delete minimal.parentId;
  delete minimal.sortOrder;
  delete minimal.createdAt;
  delete minimal.updatedAt;
  const canonical = decodeCanonicalReviewDocument(minimal);
  assert.equal(canonical.revision, canonical.version);
  assert.equal(canonical.parentId, null);
  assert.equal(canonical.sortOrder, 0);
  assert.equal(canonical.createdAt, null);
  assert.equal(canonical.updatedAt, null);
  assert.deepEqual(decodeReviewDocument(minimal), canonical);

  const withoutVersion: Record<string, unknown> = { ...minimal, revision: 0 };
  delete withoutVersion.version;
  assert.throws(
    () => decodeCanonicalReviewDocument(withoutVersion),
    decodePath('document.version'),
  );
});

test('canonical validation rejects historical parent-id coercion and missing state defaults', () => {
  assert.throws(
    () => decodeCanonicalReviewDocument({ ...document, parentId: '' }),
    decodePath('document.parentId'),
  );
  assert.throws(
    () =>
      decodeCanonicalReviewDocument({
        ...document,
        comments: [
          {
            ...comment,
            processing: { ...pendingProcessing, status: undefined },
          },
        ],
      }),
    decodePath('document.comments[0].processing.status'),
  );
  assert.throws(
    () =>
      decodeCanonicalReviewTreeNode({
        id: 'folder-1',
        kind: 'folder',
        name: 'Folder',
        parentId: '',
        sortOrder: 0,
        createdAt: '',
        updatedAt: '',
      }),
    decodePath('node.parentId'),
  );
});

test('suggestion and tree-node decoders own their discriminated shapes', () => {
  assert.throws(() => decodeSuggestion({ ...suggestion, to: -1 }), decodePath('suggestion.to'));
  assert.throws(
    () => decodeSuggestion({ ...suggestion, from: 5, to: 3 }),
    decodePath('suggestion.to'),
  );
  assert.throws(
    () => decodeSuggestion({ ...suggestion, status: 'done' }),
    decodePath('suggestion.status'),
  );
  assert.throws(
    () => decodeSuggestion({ ...suggestion, expected: '', replacement: '' }),
    decodePath('suggestion'),
  );
  const folder = decodeReviewTreeNode({
    id: 'folder-1',
    kind: 'folder',
    name: 'Folder',
    parentId: null,
    sortOrder: 0,
    createdAt: '',
    updatedAt: '',
    documentId: null,
  });
  assert.equal(folder.kind, 'folder');
  assert.equal('documentId' in folder, false);
  assert.throws(
    () => decodeReviewTreeNode({ ...folder, kind: 'workspace' }),
    decodePath('node.kind'),
  );
  assert.throws(
    () => decodeReviewTreeNode({ ...folder, unknown: true }),
    decodePath('node.unknown'),
  );
  assert.equal(tryDecodeReviewDocument({ ...document, content: 7 }), null);
  assert.equal(tryDecodeReviewDocument(document)?.id, document.id);
});
