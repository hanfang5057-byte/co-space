import type {
  CommentDocumentState,
  CommentProcessingState,
  CommentSendState,
  ReviewComment,
  ReviewDocument,
  Suggestion,
  SendInput,
} from './model.ts';
import { createReviewId } from './id.ts';
import { requiredAt } from './required-at.ts';
import { assertCommentStateInvariants } from './domain-invariants.ts';

interface CommentSelectionInput {
  quote: unknown;
  body: unknown;
  anchor: { from: unknown; to: unknown; version?: unknown };
}

const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code, faultDomain: 'core' });
};

export function createComment(
  document: CommentDocumentState,
  input: CommentSelectionInput,
  {
    createId = createReviewId,
    createdAt = () => new Date().toISOString(),
  }: { createId?: () => string; createdAt?: () => string } = {},
) {
  const comments = document?.comments;
  if (!document || !Array.isArray(comments))
    fail('UNSUPPORTED_SCHEMA', 'Document is not compatible with the review model');
  const anchor = { ...input.anchor, version: input.anchor.version ?? document.version };
  const resolved = validateCommentSelection(document, { ...input, anchor });
  const body = (input.body as string).trim();
  const quote = input.quote as string;
  const comment: ReviewComment = {
    id: createId(),
    docId: document.id,
    quote,
    body,
    anchor: { from: resolved.from, to: resolved.to, version: resolved.version },
    contextBefore: resolved.before,
    contextAfter: resolved.after,
    status: 'pending' as const,
    processing: {
      status: 'pending' as const,
      suggestionIds: [],
      reason: null,
      operationId: null,
      updatedAt: null,
    },
    createdAt: createdAt(),
  };
  assertCommentStateInvariants(comment, `comments[${comments.length}]`);
  comments.push(comment);
  return { id: document.id, comments: comments.length, comment };
}

export function assertDocumentCanBeDeleted(
  document: { comments?: Array<Pick<ReviewComment, 'status'>> } | null | undefined,
): true {
  if (!document) return fail('DOCUMENT_NOT_FOUND', 'Document not found');
  const comments = document.comments;
  if (!Array.isArray(comments))
    return fail('UNSUPPORTED_SCHEMA', 'Document is not compatible with the review model');
  if (comments.some((comment) => comment.status === 'sending'))
    fail('COMMENT_BUSY', 'A comment for this document is being sent');
  return true;
}

export function selectSuggestions(suggestions: Suggestion[], status: string = 'all'): Suggestion[] {
  const allowed = new Set(['all', 'pending', 'accepted', 'rejected', 'conflicted']);
  if (!allowed.has(status)) fail('INVALID_INPUT', 'Invalid suggestion status');
  if (!Array.isArray(suggestions))
    fail('UNSUPPORTED_SCHEMA', 'Suggestions are not compatible with the review model');
  return status === 'all' ? suggestions : suggestions.filter((item) => item.status === status);
}

export function validateCommentSelection(
  document: Pick<ReviewDocument, 'content' | 'version'>,
  { quote, body, anchor }: CommentSelectionInput,
) {
  if (!document || typeof document.content !== 'string')
    return fail('UNSUPPORTED_SCHEMA', 'Document is not compatible with the review model');
  const { from, to, version } = anchor;
  if (
    typeof body !== 'string' ||
    !body.trim() ||
    body.length > 4000 ||
    typeof quote !== 'string' ||
    !quote ||
    quote.length > 4000 ||
    typeof from !== 'number' ||
    !Number.isInteger(from) ||
    typeof to !== 'number' ||
    !Number.isInteger(to) ||
    typeof version !== 'number' ||
    !Number.isInteger(version) ||
    from < 0 ||
    to <= from ||
    to > document.content.length
  )
    return fail('INVALID_INPUT', 'Comment requires a document, body and selected text');
  if (document.version !== version)
    return fail('VERSION_CONFLICT', 'Document changed; select the text again');
  if (document.content.slice(from, to) !== quote)
    return fail('ANCHOR_STALE', 'Selected text does not match');
  return {
    from: from as number,
    to: to as number,
    version: version as number,
    before: document.content.slice(0, from as number).slice(-32),
    after: document.content.slice(to as number, (to as number) + 32),
  };
}

export function resolveCommentAnchor(
  text: string,
  comment: Pick<ReviewComment, 'quote' | 'anchor' | 'contextBefore' | 'contextAfter'>,
  version: number,
): { from: number; to: number } | null {
  const anchor = comment.anchor;
  if (typeof comment.quote !== 'string' || !comment.quote || !Number.isInteger(anchor.version))
    return null;
  const before = comment.contextBefore;
  const after = comment.contextAfter;
  if (anchor.version === version) {
    const from = anchor.from;
    const to = anchor.to;
    if (
      typeof from === 'number' &&
      Number.isInteger(from) &&
      typeof to === 'number' &&
      Number.isInteger(to) &&
      from >= 0 &&
      to <= text.length &&
      text.slice(from, to) === comment.quote
    )
      return { from, to };
  }
  const quoteMatches: Array<{ from: number; to: number; score: number }> = [];
  for (let at = text.indexOf(comment.quote); at !== -1; at = text.indexOf(comment.quote, at + 1)) {
    const actualBefore = text.slice(Math.max(0, at - before.length), at);
    const actualAfter = text.slice(
      at + comment.quote.length,
      at + comment.quote.length + after.length,
    );
    let score = 0;
    if (
      before &&
      (actualBefore === before || actualBefore.endsWith(before) || before.endsWith(actualBefore))
    )
      score++;
    if (
      after &&
      (actualAfter === after || actualAfter.startsWith(after) || after.startsWith(actualAfter))
    )
      score++;
    quoteMatches.push({ from: at, to: at + comment.quote.length, score });
  }
  if (quoteMatches.length === 1) {
    const match = requiredAt(quoteMatches, 0);
    return { from: match.from, to: match.to };
  }
  quoteMatches.sort((a, b) => b.score - a.score);
  const bestQuote = quoteMatches[0];
  const nextQuote = quoteMatches[1];
  if (bestQuote && nextQuote && bestQuote.score > nextQuote.score)
    return { from: bestQuote.from, to: bestQuote.to };

  if (!before && !after) return null;
  const occurrences = (needle: string, inText: string): number[] => {
    const found = [];
    for (let at = inText.indexOf(needle); at !== -1; at = inText.indexOf(needle, at + 1))
      found.push(at);
    return found;
  };
  const lengths = (value: string): number[] => [
    ...new Set([value.length, 24, 16, 8].filter((length) => length >= 4 && length <= value.length)),
  ];
  const lefts = [];
  for (const length of lengths(before))
    for (const at of occurrences(before.slice(-length), text))
      lefts.push({ end: at + length, score: length });
  const rights = [];
  for (const length of lengths(after))
    for (const at of occurrences(after.slice(0, length), text))
      rights.push({ start: at, score: length });
  if (!before) lefts.push({ end: 0, score: 0 });
  if (!after) rights.push({ start: text.length, score: 0 });
  const candidates: Array<{ from: number; to: number; score: number; distance: number }> = [];
  const oldFrom =
    typeof anchor.from === 'number' && Number.isInteger(anchor.from) ? anchor.from : 0;
  for (const left of lefts)
    for (const right of rights)
      if (left.end < right.start)
        candidates.push({
          from: left.end,
          to: right.start,
          score: left.score + right.score,
          distance: Math.abs(left.end - oldFrom),
        });
  candidates.sort((a, b) => b.score - a.score || a.distance - b.distance);
  if (
    !candidates.length ||
    (candidates.length > 1 &&
      requiredAt(candidates, 0).score === requiredAt(candidates, 1).score &&
      requiredAt(candidates, 0).distance === requiredAt(candidates, 1).distance)
  )
    return null;
  const bestCandidate = requiredAt(candidates, 0);
  return { from: bestCandidate.from, to: bestCandidate.to };
}

export function linkSuggestionsToComment(
  document: Pick<ReviewDocument, 'id' | 'comments' | 'suggestions'>,
  {
    commentId,
    suggestionIds,
    operationId,
    updatedAt = new Date().toISOString(),
  }: { commentId: string; suggestionIds: string[]; operationId: string; updatedAt?: string },
) {
  if (!document || !Array.isArray(document.comments) || !Array.isArray(document.suggestions))
    fail('UNSUPPORTED_SCHEMA', 'Document is not compatible with the review model');
  const comment = document.comments.find((item) => item.id === commentId);
  if (!comment) return fail('COMMENT_NOT_FOUND', 'Comment not found');
  if (comment.status === 'sending') fail('COMMENT_BUSY', 'Comment is being sent');
  if (
    !Array.isArray(suggestionIds) ||
    !suggestionIds.length ||
    new Set(suggestionIds).size !== suggestionIds.length
  )
    fail('INVALID_INPUT', 'Comment suggestion IDs must be unique and non-empty');
  if (suggestionIds.some((id) => !document.suggestions.some((item) => item.id === id)))
    fail('SUGGESTION_NOT_FOUND', 'Suggestion does not belong to this document');
  const existing = comment.processing.suggestionIds;
  const replay = suggestionIds.every((id) => existing.includes(id));
  const merged = [...new Set([...existing, ...suggestionIds])];
  const firstSuggestion = requiredAt(merged, 0);
  comment.status = 'processed';
  const processing: CommentProcessingState = {
    status: 'processed',
    suggestionIds: [firstSuggestion, ...merged.slice(1)],
    reason: null,
    operationId,
    updatedAt,
  };
  comment.processing = processing;
  assertCommentStateInvariants(comment);
  return { commentId, suggestionIds: merged, replay };
}

export function deleteComment(
  document: { id: string; comments: Array<Pick<ReviewComment, 'id' | 'status'>> },
  commentId: string,
) {
  if (!document || !Array.isArray(document.comments))
    fail('UNSUPPORTED_SCHEMA', 'Document is not compatible with the review model');
  const index = document.comments.findIndex((item) => item.id === commentId);
  if (index < 0) fail('COMMENT_NOT_FOUND', 'Comment not found');
  const comment = requiredAt(document.comments, index);
  if (comment.status === 'sending') fail('COMMENT_BUSY', 'Comment is being sent');
  document.comments.splice(index, 1);
  return { docId: document.id, deleted: true };
}

export function prepareCommentSend(
  document: ReviewDocument,
  {
    commentIds,
    sessionId,
    operationId,
  }: Pick<SendInput, 'commentIds' | 'sessionId' | 'operationId'>,
) {
  if (!document || !Array.isArray(document.comments))
    fail('UNSUPPORTED_SCHEMA', 'Document is not compatible with the review model');
  if (
    typeof sessionId !== 'string' ||
    !sessionId.trim() ||
    typeof operationId !== 'string' ||
    !operationId.trim() ||
    !Array.isArray(commentIds) ||
    !commentIds.length ||
    commentIds.some((id) => typeof id !== 'string' || !id.trim()) ||
    new Set(commentIds).size !== commentIds.length
  )
    fail('INVALID_INPUT', 'Choose comments and a current session');
  const selected: ReviewComment[] = commentIds.map((id) => {
    const comment = document.comments.find((item) => item.id === id);
    if (!comment) return fail('COMMENT_NOT_FOUND', 'Comment not found');
    return comment;
  });
  const existing = selected
    .map((comment) => comment.send)
    .filter((send): send is CommentSendState => send?.operationId === operationId);
  if (existing.length) {
    const prior = requiredAt(existing, 0);
    if (
      selected.length !== prior.commentIds.length ||
      selected.some((comment) => !prior.commentIds.includes(comment.id)) ||
      prior.sessionId !== sessionId
    )
      fail('OPERATION_ID_CONFLICT', 'Operation ID reused with different input');
    return {
      requestId: operationId,
      sessionId,
      comments: prior.comments,
      status: prior.status,
    };
  }
  if (selected.some((comment) => comment.send?.operationId === operationId))
    fail('OPERATION_ID_CONFLICT', 'Operation ID reused with different input');
  // `unknown` is retryable only through an explicit user action with a new
  // operation ID: the previous attempt may or may not have reached the host.
  if (selected.some((comment) => !['pending', 'failed', 'unknown'].includes(comment.status)))
    fail(
      'COMMENT_NOT_SENDABLE',
      'Comment is currently sending, awaiting Agent processing, or already processed',
    );
  const comments = selected.map((comment) => ({
    id: comment.id,
    docId: document.id,
    quote: comment.quote,
    body: comment.body,
    anchor: comment.anchor,
    stale: resolveCommentAnchor(document.content, comment, document.version) === null,
  }));
  for (const comment of selected) {
    comment.status = 'sending';
    comment.send = {
      operationId,
      sessionId,
      status: 'sending',
      commentIds: [...commentIds],
      comments,
      error: null,
    };
    assertCommentStateInvariants(comment);
  }
  return { requestId: operationId, sessionId, comments, status: 'sending' };
}

export function finishCommentSend(
  document: ReviewDocument,
  {
    operationId,
    status,
    error = null,
  }: { operationId: string; status: 'sent' | 'failed' | 'unknown'; error?: string | null },
) {
  if (!document || !Array.isArray(document.comments))
    fail('UNSUPPORTED_SCHEMA', 'Document is not compatible with the review model');
  if (
    typeof operationId !== 'string' ||
    !operationId ||
    !['sent', 'failed', 'unknown'].includes(status)
  )
    fail('INVALID_INPUT', 'Invalid comment send result');
  const selected = document.comments.filter((comment) => comment.send?.operationId === operationId);
  if (!selected.length) fail('SEND_NOT_FOUND', 'Send not found');
  if (
    selected.some(
      (comment) => comment.send?.status !== 'sending' && comment.send?.status !== status,
    )
  )
    fail('SEND_CONFLICT', 'Send already resolved');
  const normalizedError = error === null ? null : String(error).slice(0, 1000);
  for (const comment of selected) {
    const send = comment.send;
    if (!send) return fail('SEND_CONFLICT', 'Send state is incomplete');
    const wasProcessed = comment.status === 'processed';
    const sessionId = send.sessionId;
    if (status === 'sent') {
      if (typeof sessionId !== 'string') return fail('SEND_CONFLICT', 'Send session is missing');
      comment.send = {
        status,
        operationId,
        sessionId,
        commentIds: send.commentIds,
        comments: send.comments,
        error: null,
      };
    } else if (status === 'failed') {
      if (typeof sessionId !== 'string') return fail('SEND_CONFLICT', 'Send session is missing');
      comment.send = {
        status,
        operationId,
        sessionId,
        commentIds: send.commentIds,
        comments: send.comments,
        error: normalizedError,
      };
    } else {
      comment.send = {
        status: 'unknown',
        operationId,
        sessionId,
        commentIds: send.commentIds,
        comments: send.comments,
        error: normalizedError,
      };
    }
    comment.status = wasProcessed ? 'processed' : status;
    assertCommentStateInvariants(comment);
  }
  return { requestId: operationId, status };
}

export function recoverInterruptedCommentSends(document: ReviewDocument): number {
  if (!document || !Array.isArray(document.comments))
    fail('UNSUPPORTED_SCHEMA', 'Document is not compatible with the review model');
  let recovered = 0;
  for (const comment of document.comments)
    if (comment.status === 'sending' || comment.send?.status === 'sending') {
      const wasProcessed = comment.status === 'processed';
      comment.status = wasProcessed ? 'processed' : 'unknown';
      if (comment.send)
        comment.send = {
          status: 'unknown',
          operationId: comment.send.operationId,
          sessionId: comment.send.sessionId,
          commentIds: comment.send.commentIds,
          comments: comment.send.comments,
          error: 'interrupted',
        };
      assertCommentStateInvariants(comment);
      recovered++;
    }
  return recovered;
}
