import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertCommentStateInvariants,
  assertTreeRevision,
  commentStateInvariantViolations,
  reviewDocumentInvariantViolations,
  reviewTreeInvariantViolations,
  ReviewDomainInvariantError,
} from '../index.ts';
import type {
  CommentProcessingState,
  CommentSendState,
  ReviewComment,
  ReviewDocument,
  ReviewTreeNode,
} from '../index.ts';

const anchor = { from: 0, to: 3, version: 0 };
const pendingProcessing: CommentProcessingState = {
  status: 'pending',
  suggestionIds: [],
  reason: null,
  operationId: null,
  updatedAt: null,
};
const processedProcessing: CommentProcessingState = {
  status: 'processed',
  suggestionIds: ['suggestion-1'],
  reason: null,
  operationId: 'processing-1',
  updatedAt: '2026-01-01T00:00:00.000Z',
};
const summary = {
  id: 'comment-1',
  docId: 'doc-1',
  quote: 'abc',
  body: 'note',
  anchor,
  stale: false,
};
const baseSend: CommentSendState = {
  status: 'sent',
  operationId: 'send-1',
  sessionId: 'session-1',
  commentIds: ['comment-1'],
  comments: [summary],
  error: null,
};
const baseComment: ReviewComment = {
  id: 'comment-1',
  docId: 'doc-1',
  quote: 'abc',
  body: 'note',
  status: 'pending',
  anchor,
  contextBefore: '',
  contextAfter: '',
  processing: pendingProcessing,
  createdAt: null,
};
const baseDocument: ReviewDocument = {
  id: 'doc-1',
  title: 'Document',
  content: 'abcdef',
  version: 0,
  suggestions: [
    {
      id: 'suggestion-1',
      status: 'pending',
      baseVersion: 0,
      from: 0,
      to: 3,
      expected: 'abc',
      replacement: 'xyz',
      order: 1,
    },
  ],
  comments: [baseComment],
};

test('delivery and processing states are independent once the comment is processed', () => {
  for (const sendStatus of ['sent', 'failed', 'unknown'] as const) {
    const send: CommentSendState =
      sendStatus === 'sent'
        ? baseSend
        : sendStatus === 'failed'
          ? { ...baseSend, status: 'failed', error: 'failed' }
          : { ...baseSend, status: 'unknown', error: 'unknown' };
    const comment: ReviewComment = {
      ...baseComment,
      status: 'processed',
      processing: processedProcessing,
      send,
    };
    assert.deepEqual(commentStateInvariantViolations(comment), []);
  }
  assert.deepEqual(
    commentStateInvariantViolations({
      ...baseComment,
      status: 'failed',
      processing: {
        status: 'needs_clarification',
        suggestionIds: [],
        reason: 'Need the surrounding section',
        operationId: 'clarify-1',
        updatedAt: 'now',
      },
      send: { ...baseSend, status: 'failed', error: 'network' },
    }),
    [],
  );
});

test('contradictory delivery, processing and lifecycle combinations keep failing', () => {
  assert.ok(
    commentStateInvariantViolations({
      ...baseComment,
      status: 'processed',
      processing: processedProcessing,
      send: { ...baseSend, status: 'sending', error: null },
    }).length,
  );
  assert.ok(
    commentStateInvariantViolations({
      ...baseComment,
      status: 'failed',
      send: baseSend,
    }).length,
  );
  assert.ok(
    commentStateInvariantViolations({
      ...baseComment,
      status: 'sent',
      processing: processedProcessing,
      send: baseSend,
    }).length,
  );
  assert.ok(commentStateInvariantViolations({ ...baseComment, status: 'sending' }).length);
  assert.throws(
    () => assertCommentStateInvariants({ ...baseComment, status: 'sent' }),
    (error: unknown) =>
      error instanceof ReviewDomainInvariantError &&
      error.code === 'INVALID_DOMAIN_STATE' &&
      error.path === 'comment.send',
  );
});

test('document invariants treat a send recipient list as an immutable history', () => {
  const send: CommentSendState = {
    ...baseSend,
    commentIds: ['deleted-comment', 'comment-1'],
    comments: [{ ...summary, id: 'deleted-comment' }, summary],
  };
  const document: ReviewDocument = {
    ...baseDocument,
    comments: [
      {
        ...baseComment,
        status: 'processed',
        processing: processedProcessing,
        send,
      },
    ],
  };
  assert.deepEqual(reviewDocumentInvariantViolations(document), []);
  assert.ok(
    reviewDocumentInvariantViolations({
      ...document,
      comments: [{ ...document.comments[0]!, docId: 'other-document' }],
    }).some((item) => item.path === 'comments[0].docId'),
  );
  assert.ok(
    reviewDocumentInvariantViolations({
      ...document,
      comments: [
        {
          ...document.comments[0]!,
          processing: { ...processedProcessing, suggestionIds: ['missing'] },
        },
      ],
    }).some((item) => item.path === 'comments[0].processing.suggestionIds'),
  );
});

test('tree invariants reject broken parents, cycles, duplicates and placement drift', () => {
  const documentNode: ReviewTreeNode = {
    id: 'document:doc-1',
    kind: 'document',
    documentId: 'doc-1',
    parentId: 'folder-1',
    sortOrder: 0,
    createdAt: 'now',
    updatedAt: 'now',
  };
  const folder: ReviewTreeNode = {
    id: 'folder-1',
    kind: 'folder',
    name: 'Folder',
    parentId: null,
    sortOrder: 0,
    createdAt: 'now',
    updatedAt: 'now',
  };
  const tree = {
    documents: [{ ...baseDocument, parentId: 'folder-1', sortOrder: 0 }],
    nodes: [folder, documentNode],
    treeRevision: 0,
  };
  assert.deepEqual(reviewTreeInvariantViolations(tree), []);
  assert.ok(
    reviewTreeInvariantViolations({
      ...tree,
      treeRevision: Number.MAX_SAFE_INTEGER + 1,
    }).some((item) => item.path === 'treeRevision'),
  );
  assert.throws(
    () => assertTreeRevision(Number.MAX_SAFE_INTEGER + 1),
    (error: unknown) =>
      error instanceof ReviewDomainInvariantError &&
      error.code === 'INVALID_DOMAIN_STATE' &&
      error.path === 'treeRevision',
  );
  assert.ok(
    reviewTreeInvariantViolations({
      ...tree,
      nodes: [folder, { ...documentNode, parentId: 'missing' }],
    }).some((item) => item.message === 'Parent folder was not found'),
  );
  assert.ok(
    reviewTreeInvariantViolations({
      documents: [],
      nodes: [{ ...folder, parentId: 'folder-1' }],
    }).some((item) => item.message.includes('cycle')),
  );
  assert.ok(
    reviewTreeInvariantViolations({
      ...tree,
      nodes: [folder, folder, documentNode],
    }).some((item) => item.message === 'Duplicate tree node IDs'),
  );
  assert.ok(
    reviewTreeInvariantViolations({
      ...tree,
      documents: [{ ...tree.documents[0]!, sortOrder: 3 }],
    }).some((item) => item.message.includes('placement')),
  );
  assert.ok(
    reviewTreeInvariantViolations({
      ...tree,
      documents: [],
      nodes: [folder, documentNode],
    }).some((item) => item.message === 'Document node has no document record'),
  );
  const hiddenPartial = reviewTreeInvariantViolations(
    { ...tree, documents: [] },
    { completeDocuments: false },
  );
  assert.deepEqual(hiddenPartial, []);
});
