import assert from 'node:assert/strict';
import test from 'node:test';
import {
  decodeReviewDocument,
  type CommentProcessingState,
  type CommentSendState,
  type ReviewComment,
  type ReviewDocument,
} from '../packages/review-core/index.ts';

const anchor = { from: 0, to: 3, version: 0 };
const summary = {
  id: 'comment-1',
  docId: 'doc-1',
  quote: 'abc',
  body: 'note',
  anchor,
  stale: false,
};

function compileValidDomainValues(): void {
  const pending: CommentProcessingState = {
    status: 'pending',
    suggestionIds: [],
    reason: null,
    operationId: null,
    updatedAt: null,
  };
  const processed: CommentProcessingState = {
    status: 'processed',
    suggestionIds: ['suggestion-1'],
    reason: null,
    operationId: 'process-1',
    updatedAt: 'now',
  };
  const sending: CommentSendState = {
    status: 'sending',
    operationId: 'send-1',
    sessionId: 'session-1',
    commentIds: ['comment-1'],
    comments: [summary],
    error: null,
  };
  const unknownAfterRecovery: CommentSendState = {
    status: 'unknown',
    operationId: 'send-1',
    sessionId: null,
    commentIds: ['comment-1'],
    comments: [summary],
    error: 'interrupted',
  };
  const comment: ReviewComment = {
    id: 'comment-1',
    docId: 'doc-1',
    quote: 'abc',
    body: 'note',
    status: 'pending',
    anchor,
    contextBefore: '',
    contextAfter: '',
    processing: pending,
    createdAt: null,
  };
  const document: ReviewDocument = {
    id: 'doc-1',
    title: 'Document',
    content: 'abcdef',
    version: 0,
    suggestions: [],
    comments: [comment],
  };
  void processed;
  void sending;
  void unknownAfterRecovery;
  void document;
}

const sendLabels: Record<CommentSendState['status'], string> = {
  sending: 'Sending',
  sent: 'Sent',
  failed: 'Failed',
  unknown: 'Unknown',
};
const processingLabels: Record<CommentProcessingState['status'], string> = {
  pending: 'Pending',
  processed: 'Processed',
  needs_clarification: 'Needs clarification',
};

function compileInvalidDomainValues(raw: object): void {
  // @ts-expect-error a sending state must name the host session
  const sendingWithoutSession: CommentSendState = {
    status: 'sending',
    operationId: 'send-1',
    commentIds: ['comment-1'],
    comments: [summary],
    error: null,
  };
  // @ts-expect-error operation identity is required for every send state
  const sendingWithoutOperation: CommentSendState = {
    status: 'sending',
    sessionId: 'session-1',
    commentIds: ['comment-1'],
    comments: [summary],
    error: null,
  };
  // @ts-expect-error a successfully sent message cannot carry an error
  const sentWithError: CommentSendState = {
    status: 'sent',
    operationId: 'send-1',
    sessionId: 'session-1',
    commentIds: ['comment-1'],
    comments: [summary],
    error: 'late failure',
  };
  // @ts-expect-error an unknown send may omit its session but not its state
  const pendingSend: CommentSendState = { ...summary, status: 'pending' };
  // @ts-expect-error processed processing requires at least one linked suggestion
  const processedWithoutSuggestion: CommentProcessingState = {
    status: 'processed',
    suggestionIds: [],
    reason: null,
    operationId: null,
    updatedAt: null,
  };
  // @ts-expect-error pending processing cannot claim linked suggestions
  const pendingWithSuggestion: CommentProcessingState = {
    status: 'pending',
    suggestionIds: ['suggestion-1'],
    reason: null,
    operationId: null,
    updatedAt: null,
  };
  // @ts-expect-error state-specific fields are not a bag of optional properties
  const missingProcessingFields: CommentProcessingState = {
    status: 'pending',
    suggestionIds: [],
  };
  // @ts-expect-error a comment cannot omit the owning document
  const commentWithoutDocument: ReviewComment = {
    id: 'comment-1',
    quote: 'abc',
    body: 'note',
    status: 'pending',
    anchor,
    contextBefore: '',
    contextAfter: '',
    processing: {
      status: 'pending',
      suggestionIds: [],
      reason: null,
      operationId: null,
      updatedAt: null,
    },
    createdAt: null,
  };
  // @ts-expect-error an arbitrary object is not an authoritative ReviewDocument
  const domain: ReviewDocument = raw;
  // A historical storage DTO is not directly usable as domain data.
  const historicalComment: ReviewComment = {
    id: 'comment-1',
    docId: 'doc-1',
    quote: 'abc',
    // @ts-expect-error the historical text alias is not a domain field
    text: 'note',
    status: 'pending',
    from: 0,
    to: 3,
    docVersion: 0,
    context_before: '',
    context_after: '',
    processing: {
      status: 'pending',
      suggestionIds: [],
      reason: null,
      operationId: null,
      updatedAt: null,
    },
    createdAt: null,
  };
  // @ts-expect-error a new delivery state cannot silently enter the existing union
  const newState: CommentSendState = { status: 'queued' };
  // @ts-expect-error the status-label map must cover every delivery state
  const incompleteLabels: Record<CommentSendState['status'], string> = {
    sending: 'Sending',
    sent: 'Sent',
  };
  void sendingWithoutSession;
  void sendingWithoutOperation;
  void sentWithError;
  void pendingSend;
  void processedWithoutSuggestion;
  void pendingWithSuggestion;
  void missingProcessingFields;
  void commentWithoutDocument;
  void domain;
  void historicalComment;
  void newState;
  void incompleteLabels;
}

function decodeOnlyAtBoundary(raw: unknown): ReviewDocument {
  return decodeReviewDocument(raw);
}

test('the domain-model negative suite is part of the workspace typecheck', () => {
  assert.equal(typeof compileValidDomainValues, 'function');
  assert.equal(typeof compileInvalidDomainValues, 'function');
  assert.equal(typeof decodeOnlyAtBoundary, 'function');
  assert.equal(sendLabels.sending, 'Sending');
  assert.equal(processingLabels.pending, 'Pending');
});
