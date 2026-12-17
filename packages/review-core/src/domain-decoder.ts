import {
  COMMENT_PROCESSING_STATUSES,
  COMMENT_SEND_STATUSES,
  COMMENT_STATUSES,
  SUGGESTION_STATUSES,
  type CommentAnchor,
  type CommentProcessingState,
  type CommentProcessingStatus,
  type CommentSendState,
  type CommentSendSummary,
  type CommentStatus,
  type ReviewComment,
  type ReviewDocument,
  type ReviewTreeNode,
  type Suggestion,
} from './model.ts';
import { resolveCommentAnchor } from './comments.ts';
import {
  commentStateInvariantViolations,
  reviewDocumentInvariantViolations,
} from './domain-invariants.ts';

/**
 * The only decoder for persisted review-domain data.
 *
 * It accepts the current representation and the historical spellings that
 * were previously read locally by each storage adapter. Conversion is
 * deterministic: reading the same input twice, or reading the value written
 * after one decode, yields the same canonical object. Conflicting aliases are
 * rejected instead of choosing one by truthiness or arrival order.
 *
 * Errors carry only a structural path and a fixed message. Stored content is
 * never copied into an error, diagnostic event, or API response.
 */
export class ReviewDomainDecodeError extends Error {
  readonly code = 'UNSUPPORTED_SCHEMA' as const;
  readonly faultDomain = 'core' as const;
  readonly path: string;

  constructor(path: string, message: string) {
    super(`${message} (${path})`);
    this.name = 'ReviewDomainDecodeError';
    this.path = path;
  }
}

type UnknownRecord = Record<string, unknown>;
type DecodeMode = 'historical' | 'canonical';
interface CommentDecodeContext {
  documentId: string;
  content: string;
  version: number;
}

function fails(path: string, message: string): never {
  throw new ReviewDomainDecodeError(path, message);
}
const isRecord = (value: unknown): value is UnknownRecord =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const has = (value: UnknownRecord, key: string): boolean =>
  Object.hasOwn(value, key) && value[key] !== undefined;
const record = (value: unknown, path: string): UnknownRecord =>
  isRecord(value) ? value : fails(path, 'Expected an object');
const onlyKeys = (value: UnknownRecord, allowed: ReadonlySet<string>, path: string): void => {
  for (const key of Object.keys(value))
    if (!allowed.has(key)) fails(`${path}.${key}`, 'Unexpected field');
};
const text = (value: unknown, path: string): string =>
  typeof value === 'string' ? value : fails(path, 'Expected text');
const nonEmptyText = (value: unknown, path: string): string => {
  const result = text(value, path);
  if (!result.trim()) fails(path, 'Expected non-empty text');
  return result;
};
const optionalText = (value: unknown, path: string): string | undefined =>
  value === undefined ? undefined : text(value, path);
const nullableText = (value: unknown, path: string): string | null =>
  value === undefined || value === null ? null : text(value, path);
const integer = (value: unknown, path: string): number =>
  typeof value === 'number' && Number.isSafeInteger(value)
    ? value
    : fails(path, 'Expected an integer');
const nonNegativeInteger = (value: unknown, path: string): number => {
  const result = integer(value, path);
  if (result < 0) fails(path, 'Expected a non-negative integer');
  return result;
};
const optionalNonNegativeInteger = (value: unknown, path: string): number | undefined =>
  value === undefined ? undefined : nonNegativeInteger(value, path);
const stringArray = (value: unknown, path: string, nonEmpty = false): string[] => {
  if (!Array.isArray(value)) return fails(path, 'Expected an array');
  const result = value.map((item, index) => nonEmptyText(item, `${path}[${index}]`));
  if (nonEmpty && result.length === 0) fails(path, 'Expected at least one entry');
  if (new Set(result).size !== result.length) fails(path, 'Expected unique entries');
  return result;
};
const recordArray = (value: unknown, path: string): UnknownRecord[] => {
  if (!Array.isArray(value)) fails(path, 'Expected an array');
  return value.map((item, index) => record(item, `${path}[${index}]`));
};
const enumValue = <Value extends string>(
  value: unknown,
  values: readonly Value[],
  path: string,
): Value => {
  if (typeof value !== 'string' || !values.includes(value as Value))
    fails(path, 'Unknown state value');
  return value as Value;
};
const sameStrings = (left: readonly string[], right: readonly string[]): boolean =>
  left.length === right.length && left.every((value) => right.includes(value));
const sameAlias = (left: unknown, right: unknown): boolean =>
  left === undefined || right === undefined || left === right;
const contextFor = (content: string, from: number, to: number) => ({
  before: content.slice(0, from).slice(-32),
  after: content.slice(to, to + 32),
});
function optionalParentId(value: unknown, path: string, canonical: boolean): string | null {
  if (value === undefined || value === null) return null;
  const parentId = text(value, path);
  if (canonical && parentId === '') fails(path, 'Canonical parent ID cannot be empty');
  return canonical ? parentId : parentId || null;
}

const SUGGESTION_KEYS = new Set([
  'id',
  'status',
  'baseVersion',
  'from',
  'to',
  'expected',
  'replacement',
  'order',
  'before',
  'after',
  'author',
  'explanation',
  'createdAt',
]);

/** Decode a stored suggestion without inventing missing state. */
export function decodeSuggestion(value: unknown, path = 'suggestion'): Suggestion {
  const raw = record(value, path);
  onlyKeys(raw, SUGGESTION_KEYS, path);
  const id = nonEmptyText(raw.id, `${path}.id`);
  const status = enumValue(raw.status, SUGGESTION_STATUSES, `${path}.status`);
  const baseVersion = nonNegativeInteger(raw.baseVersion, `${path}.baseVersion`);
  const from = nonNegativeInteger(raw.from, `${path}.from`);
  const to = nonNegativeInteger(raw.to, `${path}.to`);
  if (to < from) fails(`${path}.to`, 'Must not precede from');
  const expected = text(raw.expected, `${path}.expected`);
  const replacement = text(raw.replacement, `${path}.replacement`);
  if (!expected && !replacement) fails(path, 'Expected and replacement cannot both be empty');
  const order = nonNegativeInteger(raw.order, `${path}.order`);
  const before = optionalText(raw.before, `${path}.before`);
  const after = optionalText(raw.after, `${path}.after`);
  const author = optionalText(raw.author, `${path}.author`);
  const explanation = optionalText(raw.explanation, `${path}.explanation`);
  const createdAt =
    raw.createdAt === undefined || raw.createdAt === null
      ? null
      : text(raw.createdAt, `${path}.createdAt`);
  return {
    id,
    status,
    baseVersion,
    from,
    to,
    expected,
    replacement,
    order,
    ...(before === undefined ? {} : { before }),
    ...(after === undefined ? {} : { after }),
    ...(author === undefined ? {} : { author }),
    ...(explanation === undefined ? {} : { explanation }),
    ...(raw.createdAt === undefined ? {} : { createdAt }),
  };
}

const ANCHOR_KEYS = new Set(['from', 'to', 'version']);

/** Decode the single canonical comment anchor. */
export function decodeCommentAnchor(value: unknown, path = 'anchor'): CommentAnchor {
  const raw = record(value, path);
  onlyKeys(raw, ANCHOR_KEYS, path);
  const from = nonNegativeInteger(raw.from, `${path}.from`);
  const to = nonNegativeInteger(raw.to, `${path}.to`);
  if (to <= from) fails(`${path}.to`, 'Must follow from');
  const version = nonNegativeInteger(raw.version, `${path}.version`);
  return { from, to, version };
}

function historicalProcessingSuggestions(value: unknown, path: string): void {
  for (const [index, item] of recordArray(value, path).entries()) {
    const itemPath = `${path}[${index}]`;
    const raw = record(item, itemPath);
    onlyKeys(raw, new Set(['id', 'status']), itemPath);
    nonEmptyText(raw.id, `${itemPath}.id`);
    enumValue(raw.status, SUGGESTION_STATUSES, `${itemPath}.status`);
  }
}

const PROCESSING_KEYS = new Set([
  'status',
  'suggestionIds',
  'suggestions',
  'reason',
  'operationId',
  'updatedAt',
]);

/**
 * Decode agent-processing state and reconcile its historical top-level
 * `suggestionIds` alias. The alias is accepted only when it agrees with the
 * nested ownership; disagreement is corruption, not a merge order.
 */
export function decodeCommentProcessingState(
  value: unknown,
  commentStatus: CommentStatus,
  topLevelSuggestionIds: unknown,
  path = 'processing',
  mode: DecodeMode = 'historical',
): CommentProcessingState {
  const canonical = mode === 'canonical';
  const raw = !canonical && value === undefined ? {} : record(value, path);
  onlyKeys(raw, canonical ? CANONICAL_PROCESSING_KEYS : PROCESSING_KEYS, path);
  if (canonical)
    requireCanonicalFields(
      raw,
      ['status', 'suggestionIds', 'reason', 'operationId', 'updatedAt'],
      path,
    );
  if (!canonical && has(raw, 'suggestions'))
    historicalProcessingSuggestions(raw.suggestions, `${path}.suggestions`);
  if (canonical && topLevelSuggestionIds !== undefined)
    fails('suggestionIds', 'Historical suggestion alias is not allowed');
  const topIds =
    topLevelSuggestionIds === undefined
      ? undefined
      : stringArray(topLevelSuggestionIds, 'suggestionIds');
  const nestedIds = has(raw, 'suggestionIds')
    ? stringArray(raw.suggestionIds, `${path}.suggestionIds`)
    : undefined;
  if (topIds && nestedIds && !sameStrings(topIds, nestedIds))
    fails(path, 'Conflicting suggestion ID fields');
  const suggestionIds = nestedIds ?? topIds ?? [];
  const explicitStatus = has(raw, 'status');
  const status: CommentProcessingStatus = explicitStatus
    ? enumValue(raw.status, COMMENT_PROCESSING_STATUSES, `${path}.status`)
    : canonical
      ? fails(`${path}.status`, 'Missing canonical field')
      : commentStatus === 'processed'
        ? 'processed'
        : 'pending';
  const reason = nullableText(raw.reason, `${path}.reason`);
  const operationId = nullableText(raw.operationId, `${path}.operationId`);
  const updatedAt = nullableText(raw.updatedAt, `${path}.updatedAt`);
  if (status === 'pending' && suggestionIds.length > 0)
    fails(path, 'Pending processing cannot have linked suggestions');
  if (status === 'processed') {
    const first = suggestionIds[0];
    if (first === undefined) fails(path, 'Processed comments require a suggestion');
    return {
      status,
      suggestionIds: [first, ...suggestionIds.slice(1)],
      reason,
      operationId,
      updatedAt,
    };
  }
  if (status === 'pending') return { status, suggestionIds: [], reason, operationId, updatedAt };
  return { status, suggestionIds, reason, operationId, updatedAt };
}

const SEND_KEYS = new Set([
  'status',
  'operationId',
  'sessionId',
  'commentIds',
  'comments',
  'error',
  'docId',
]);
const SEND_SUMMARY_KEYS = new Set(['id', 'docId', 'quote', 'body', 'text', 'anchor', 'stale']);
const LIFECYCLE_STATUSES: readonly CommentStatus[] = COMMENT_STATUSES;

function sendSummary(
  value: unknown,
  context: CommentDecodeContext,
  path: string,
  mode: DecodeMode = 'historical',
): CommentSendSummary {
  const canonical = mode === 'canonical';
  const raw = record(value, path);
  onlyKeys(raw, canonical ? CANONICAL_SEND_SUMMARY_KEYS : SEND_SUMMARY_KEYS, path);
  if (canonical)
    requireCanonicalFields(raw, ['id', 'docId', 'quote', 'body', 'anchor', 'stale'], path);
  const id = nonEmptyText(raw.id, `${path}.id`);
  const docId =
    raw.docId === undefined ? context.documentId : nonEmptyText(raw.docId, `${path}.docId`);
  if (docId !== context.documentId) fails(`${path}.docId`, 'Belongs to another document');
  const quote = text(raw.quote, `${path}.quote`);
  if (!quote) fails(`${path}.quote`, 'Expected non-empty quote');
  const body = raw.body === undefined ? undefined : text(raw.body, `${path}.body`);
  const legacyText = canonical ? undefined : optionalText(raw.text, `${path}.text`);
  if (body === undefined && legacyText === undefined)
    fails(`${path}.body`, 'A send summary body is required');
  if (body !== undefined && legacyText !== undefined && legacyText !== body)
    fails(`${path}.text`, 'Conflicts with body');
  let canonicalBody: string;
  if (body === undefined) {
    if (canonical) return fails(`${path}.body`, 'A send summary body is required');
    if (legacyText === undefined) return fails(`${path}.body`, 'A send summary body is required');
    canonicalBody = legacyText;
  } else canonicalBody = body;
  const anchor = decodeCommentAnchor(raw.anchor, `${path}.anchor`);
  const stale =
    raw.stale === undefined
      ? canonical
        ? fails(`${path}.stale`, 'Missing canonical field')
        : resolveCommentAnchor(
            context.content,
            { quote, anchor, contextBefore: '', contextAfter: '' },
            context.version,
          ) === null
      : typeof raw.stale === 'boolean'
        ? raw.stale
        : fails(`${path}.stale`, 'Expected a boolean');
  return { id, docId, quote, body: canonicalBody, anchor, stale };
}

/**
 * Decode one delivery state. Session IDs are required while a send is active
 * or known to have succeeded; only the recovery state may have lost one.
 */
export function decodeCommentSendState(
  value: unknown,
  context: CommentDecodeContext,
  commentId: string,
  path = 'send',
  mode: DecodeMode = 'historical',
): CommentSendState {
  const canonical = mode === 'canonical';
  const raw = record(value, path);
  onlyKeys(raw, canonical ? CANONICAL_SEND_KEYS : SEND_KEYS, path);
  if (canonical)
    requireCanonicalFields(
      raw,
      ['status', 'operationId', 'sessionId', 'commentIds', 'comments', 'error'],
      path,
    );
  const status = enumValue(raw.status, COMMENT_SEND_STATUSES, `${path}.status`);
  if (raw.docId !== undefined && raw.docId !== context.documentId)
    fails(`${path}.docId`, 'Belongs to another document');
  const operationId = nonEmptyText(raw.operationId, `${path}.operationId`);
  const sessionId =
    raw.sessionId === undefined || raw.sessionId === null
      ? null
      : nonEmptyText(raw.sessionId, `${path}.sessionId`);
  if (sessionId === null && status !== 'unknown')
    fails(`${path}.sessionId`, 'Only an unknown send may omit its session');
  const commentIds = stringArray(raw.commentIds, `${path}.commentIds`, true);
  if (!commentIds.includes(commentId))
    fails(`${path}.commentIds`, 'Must include the owning comment');
  const comments = recordArray(raw.comments, `${path}.comments`).map((item, index) =>
    sendSummary(item, context, `${path}.comments[${index}]`, mode),
  );
  if (comments.length !== commentIds.length)
    fails(`${path}.comments`, 'Must contain one summary per comment');
  if (
    !sameStrings(
      comments.map((item) => item.id),
      commentIds,
    )
  )
    fails(`${path}.comments`, 'Summaries do not match the selected comments');
  const error = nullableText(raw.error, `${path}.error`);
  if ((status === 'sending' || status === 'sent') && error !== null)
    fails(`${path}.error`, 'Resolved delivery cannot have an error');
  if (status === 'sending') {
    if (sessionId === null) return fails(`${path}.sessionId`, 'Send session is missing');
    return { status, operationId, sessionId, commentIds, comments, error: null };
  }
  if (status === 'sent') {
    if (sessionId === null) return fails(`${path}.sessionId`, 'Send session is missing');
    return { status, operationId, sessionId, commentIds, comments, error: null };
  }
  if (status === 'failed') {
    if (sessionId === null) return fails(`${path}.sessionId`, 'Send session is missing');
    return { status, operationId, sessionId, commentIds, comments, error };
  }
  return { status, operationId, sessionId, commentIds, comments, error };
}

const COMMENT_KEYS = new Set([
  'id',
  'docId',
  'quote',
  'body',
  'text',
  'status',
  'anchor',
  'from',
  'to',
  'docVersion',
  'contextBefore',
  'contextAfter',
  'context_before',
  'context_after',
  'processing',
  'send',
  'createdAt',
  'suggestionIds',
  'requestId',
  'resolved',
  'stale',
  'author',
]);

/**
 * Decode one comment into the canonical domain representation.
 *
 * Legacy aliases are accepted only where the historical producer is known.
 * `resolved`, `stale` and `author` are presentation/legacy-derived fields and
 * are intentionally not persisted in the domain object.
 */
export function decodeReviewComment(
  value: unknown,
  context: CommentDecodeContext,
  path = 'comment',
  mode: DecodeMode = 'historical',
): ReviewComment {
  const canonical = mode === 'canonical';
  const raw = record(value, path);
  onlyKeys(raw, canonical ? CANONICAL_COMMENT_KEYS : COMMENT_KEYS, path);
  if (canonical)
    requireCanonicalFields(
      raw,
      [
        'id',
        'docId',
        'quote',
        'body',
        'status',
        'anchor',
        'contextBefore',
        'contextAfter',
        'processing',
        'createdAt',
      ],
      path,
    );
  const id = nonEmptyText(raw.id, `${path}.id`);
  const docId = canonical
    ? nonEmptyText(raw.docId, `${path}.docId`)
    : raw.docId === undefined
      ? context.documentId
      : nonEmptyText(raw.docId, `${path}.docId`);
  if (docId !== context.documentId) fails(`${path}.docId`, 'Belongs to another document');
  let canonicalBody: string;
  if (canonical) {
    canonicalBody = text(raw.body, `${path}.body`);
  } else {
    const body = raw.body === undefined ? undefined : text(raw.body, `${path}.body`);
    const legacyText = optionalText(raw.text, `${path}.text`);
    if (raw.body === undefined && legacyText === undefined)
      fails(`${path}.body`, 'A comment body is required');
    if (raw.body !== undefined && legacyText !== undefined && legacyText !== body)
      fails(`${path}.text`, 'Conflicts with body');
    if (body === undefined) {
      if (legacyText === undefined) return fails(`${path}.body`, 'A comment body is required');
      canonicalBody = legacyText;
    } else canonicalBody = body;
  }
  if (!canonicalBody.trim() || canonicalBody.length > 4000)
    fails(`${path}.body`, 'Comment body is empty or too long');
  const quote = text(raw.quote, `${path}.quote`);
  if (!quote || quote.length > 4000) fails(`${path}.quote`, 'Comment quote is empty or too long');
  let status = enumValue(raw.status, LIFECYCLE_STATUSES, `${path}.status`);
  let anchor: CommentAnchor;
  if (canonical) {
    anchor = decodeCommentAnchor(raw.anchor, `${path}.anchor`);
  } else if (raw.anchor !== undefined) {
    anchor = decodeCommentAnchor(raw.anchor, `${path}.anchor`);
    if (!sameAlias(raw.from, anchor.from)) fails(`${path}.from`, 'Conflicts with anchor');
    if (!sameAlias(raw.to, anchor.to)) fails(`${path}.to`, 'Conflicts with anchor');
    if (!sameAlias(raw.docVersion, anchor.version))
      fails(`${path}.docVersion`, 'Conflicts with anchor');
  } else {
    if (raw.from === undefined || raw.to === undefined || raw.docVersion === undefined)
      fails(`${path}.anchor`, 'A complete comment anchor is required');
    anchor = decodeCommentAnchor(
      { from: raw.from, to: raw.to, version: raw.docVersion },
      `${path}.anchor`,
    );
  }
  let contextBefore: string;
  let contextAfter: string;
  if (canonical) {
    contextBefore = text(raw.contextBefore, `${path}.contextBefore`);
    contextAfter = text(raw.contextAfter, `${path}.contextAfter`);
  } else {
    const camelBefore = optionalText(raw.contextBefore, `${path}.contextBefore`);
    const snakeBefore = optionalText(raw.context_before, `${path}.context_before`);
    if (!sameAlias(camelBefore, snakeBefore))
      fails(`${path}.context_before`, 'Conflicts with contextBefore');
    const camelAfter = optionalText(raw.contextAfter, `${path}.contextAfter`);
    const snakeAfter = optionalText(raw.context_after, `${path}.context_after`);
    if (!sameAlias(camelAfter, snakeAfter))
      fails(`${path}.context_after`, 'Conflicts with contextAfter');
    contextBefore = camelBefore ?? snakeBefore ?? '';
    contextAfter = camelAfter ?? snakeAfter ?? '';
    const contextProvided =
      raw.contextBefore !== undefined ||
      raw.context_before !== undefined ||
      raw.contextAfter !== undefined ||
      raw.context_after !== undefined;
    if (!contextProvided && context.content.slice(anchor.from, anchor.to) === quote) {
      const inferred = contextFor(context.content, anchor.from, anchor.to);
      contextBefore = inferred.before;
      contextAfter = inferred.after;
    }
  }
  const processing = decodeCommentProcessingState(
    raw.processing,
    status,
    raw.suggestionIds,
    `${path}.processing`,
    mode,
  );
  const requestId = canonical
    ? undefined
    : raw.requestId === undefined
      ? undefined
      : nonEmptyText(raw.requestId, `${path}.requestId`);
  let send: CommentSendState | undefined;
  if (raw.send !== undefined) {
    send = decodeCommentSendState(raw.send, context, id, `${path}.send`, mode);
    if (requestId !== undefined && requestId !== send.operationId)
      fails(`${path}.requestId`, 'Conflicts with send.operationId');
  } else if (requestId !== undefined) {
    // A send record without its operation row is an interrupted historical
    // attempt. Preserve the operation identity in the recovery state instead
    // of treating the comment as sendable again.
    if (!['sending', 'sent', 'failed', 'unknown'].includes(status))
      fails(`${path}.requestId`, 'A send identity conflicts with the comment lifecycle');
    status = 'unknown';
    const stale =
      resolveCommentAnchor(
        context.content,
        { quote, anchor, contextBefore, contextAfter },
        context.version,
      ) === null;
    send = {
      status: 'unknown',
      operationId: requestId,
      sessionId: null,
      commentIds: [id],
      comments: [{ id, docId, quote, body: canonicalBody, anchor, stale }],
      error: null,
    };
  }
  const createdAt =
    raw.createdAt === undefined || raw.createdAt === null
      ? null
      : text(raw.createdAt, `${path}.createdAt`);
  const comment: ReviewComment = {
    id,
    docId,
    quote,
    body: canonicalBody,
    status,
    anchor,
    contextBefore,
    contextAfter,
    processing,
    ...(send === undefined ? {} : { send }),
    createdAt,
  };
  const violation = commentStateInvariantViolations(comment, path)[0];
  if (violation) fails(violation.path, violation.message);
  return comment;
}

const DOCUMENT_KEYS = new Set([
  'id',
  'title',
  'content',
  'version',
  'revision',
  'suggestions',
  'comments',
  'parentId',
  'sortOrder',
  'createdAt',
  'updatedAt',
  'editable',
]);

/**
 * Parse untrusted persisted data into the authoritative ReviewDocument.
 *
 * Unknown fields fail closed. Derived fields written by the old migration
 * (`editable`) are accepted and dropped because they are recomputed from the
 * parsed document.
 */
export function decodeReviewDocument(
  value: unknown,
  path = 'document',
  mode: DecodeMode = 'historical',
): ReviewDocument {
  const canonical = mode === 'canonical';
  const raw = record(value, path);
  onlyKeys(raw, canonical ? CANONICAL_DOCUMENT_KEYS : DOCUMENT_KEYS, path);
  if (canonical)
    requireCanonicalFields(
      raw,
      ['id', 'title', 'content', 'version', 'suggestions', 'comments'],
      path,
    );
  const id = nonEmptyText(raw.id, `${path}.id`);
  const title = text(raw.title, `${path}.title`);
  const content = text(raw.content, `${path}.content`);
  const explicitRevision = optionalNonNegativeInteger(raw.revision, `${path}.revision`);
  const version = canonical
    ? nonNegativeInteger(raw.version, `${path}.version`)
    : raw.version === undefined
      ? (explicitRevision ?? fails(`${path}.version`, 'Document version is required'))
      : nonNegativeInteger(raw.version, `${path}.version`);
  // `revision` is an optional current field. Its absent representation has
  // always meant "the document version"; that is a documented optional-field
  // rule, not a historical alias or fallback for a missing required field.
  const revision = explicitRevision ?? version;
  const suggestions = recordArray(raw.suggestions, `${path}.suggestions`).map((item, index) =>
    decodeSuggestion(item, `${path}.suggestions[${index}]`),
  );
  const rawComments = recordArray(raw.comments, `${path}.comments`);
  const comments = rawComments.map((item, index) =>
    decodeReviewComment(
      item,
      { documentId: id, content, version },
      `${path}.comments[${index}]`,
      mode,
    ),
  );
  const parentId = optionalParentId(raw.parentId, `${path}.parentId`, canonical);
  const sortOrder = optionalNonNegativeInteger(raw.sortOrder, `${path}.sortOrder`) ?? 0;
  const createdAt = nullableText(raw.createdAt, `${path}.createdAt`);
  const updatedAt = nullableText(raw.updatedAt, `${path}.updatedAt`);
  const document: ReviewDocument = {
    id,
    title,
    content,
    version,
    revision,
    suggestions,
    comments,
    parentId,
    sortOrder,
    createdAt,
    updatedAt,
  };
  const violation = reviewDocumentInvariantViolations(document)[0];
  if (violation) fails(`${path}.${violation.path}`, violation.message);
  return document;
}

const FOLDER_KEYS = new Set([
  'id',
  'kind',
  'parentId',
  'name',
  'sortOrder',
  'createdAt',
  'updatedAt',
  'documentId',
]);
const DOCUMENT_NODE_KEYS = new Set([
  'id',
  'kind',
  'documentId',
  'parentId',
  'sortOrder',
  'createdAt',
  'updatedAt',
  'name',
]);

/** Decode the discriminated tree-node union and discard legacy spare columns. */
export function decodeReviewTreeNode(
  value: unknown,
  path = 'node',
  mode: DecodeMode = 'historical',
): ReviewTreeNode {
  const canonical = mode === 'canonical';
  const raw = record(value, path);
  const kind = raw.kind;
  if (kind === 'folder') {
    onlyKeys(raw, canonical ? CANONICAL_FOLDER_KEYS : FOLDER_KEYS, path);
    if (canonical)
      requireCanonicalFields(
        raw,
        ['id', 'kind', 'parentId', 'name', 'sortOrder', 'createdAt', 'updatedAt'],
        path,
      );
    if (raw.documentId !== undefined && raw.documentId !== null)
      fails(`${path}.documentId`, 'A folder cannot carry a document ID');
    return {
      id: nonEmptyText(raw.id, `${path}.id`),
      kind: 'folder',
      parentId: optionalParentId(raw.parentId, `${path}.parentId`, canonical),
      name: text(raw.name, `${path}.name`),
      sortOrder: canonical
        ? nonNegativeInteger(raw.sortOrder, `${path}.sortOrder`)
        : (optionalNonNegativeInteger(raw.sortOrder, `${path}.sortOrder`) ?? 0),
      createdAt: canonical
        ? text(raw.createdAt, `${path}.createdAt`)
        : (optionalText(raw.createdAt, `${path}.createdAt`) ?? ''),
      updatedAt: canonical
        ? text(raw.updatedAt, `${path}.updatedAt`)
        : (optionalText(raw.updatedAt, `${path}.updatedAt`) ?? ''),
    };
  }
  if (kind === 'document') {
    onlyKeys(raw, canonical ? CANONICAL_DOCUMENT_NODE_KEYS : DOCUMENT_NODE_KEYS, path);
    if (canonical)
      requireCanonicalFields(
        raw,
        ['id', 'kind', 'documentId', 'parentId', 'sortOrder', 'createdAt', 'updatedAt'],
        path,
      );
    if (raw.name !== undefined && raw.name !== null)
      fails(`${path}.name`, 'A document node cannot carry a folder name');
    return {
      id: nonEmptyText(raw.id, `${path}.id`),
      kind: 'document',
      documentId: nonEmptyText(raw.documentId, `${path}.documentId`),
      parentId: optionalParentId(raw.parentId, `${path}.parentId`, canonical),
      sortOrder: canonical
        ? nonNegativeInteger(raw.sortOrder, `${path}.sortOrder`)
        : (optionalNonNegativeInteger(raw.sortOrder, `${path}.sortOrder`) ?? 0),
      createdAt: canonical
        ? text(raw.createdAt, `${path}.createdAt`)
        : (optionalText(raw.createdAt, `${path}.createdAt`) ?? ''),
      updatedAt: canonical
        ? text(raw.updatedAt, `${path}.updatedAt`)
        : (optionalText(raw.updatedAt, `${path}.updatedAt`) ?? ''),
    };
  }
  return fails(`${path}.kind`, 'Unknown tree node kind');
}

/** Lookup helper used by persistence adapters that need nullable decode results. */
export function tryDecodeReviewDocument(value: unknown): ReviewDocument | null {
  try {
    return decodeReviewDocument(value);
  } catch (error: unknown) {
    if (error instanceof ReviewDomainDecodeError) return null;
    throw error;
  }
}

const CANONICAL_DOCUMENT_KEYS = new Set([
  'id',
  'title',
  'content',
  'version',
  'revision',
  'suggestions',
  'comments',
  'parentId',
  'sortOrder',
  'createdAt',
  'updatedAt',
]);
const CANONICAL_COMMENT_KEYS = new Set([
  'id',
  'docId',
  'quote',
  'body',
  'status',
  'anchor',
  'contextBefore',
  'contextAfter',
  'processing',
  'send',
  'createdAt',
]);
const CANONICAL_PROCESSING_KEYS = new Set([
  'status',
  'suggestionIds',
  'reason',
  'operationId',
  'updatedAt',
]);
const CANONICAL_SEND_KEYS = new Set([
  'status',
  'operationId',
  'sessionId',
  'commentIds',
  'comments',
  'error',
]);
const CANONICAL_SEND_SUMMARY_KEYS = new Set(['id', 'docId', 'quote', 'body', 'anchor', 'stale']);
const CANONICAL_FOLDER_KEYS = new Set([
  'id',
  'kind',
  'parentId',
  'name',
  'sortOrder',
  'createdAt',
  'updatedAt',
]);
const CANONICAL_DOCUMENT_NODE_KEYS = new Set([
  'id',
  'kind',
  'documentId',
  'parentId',
  'sortOrder',
  'createdAt',
  'updatedAt',
]);

function requireCanonicalFields(raw: UnknownRecord, fields: readonly string[], path: string): void {
  for (const field of fields)
    if (!has(raw, field)) fails(`${path}.${field}`, 'Missing canonical field');
}

/**
 * Decode current canonical data without historical aliases or fallbacks.
 *
 * This is the same shared parser used for historical reads, invoked in its
 * canonical mode. Required fields and type rules stay in one place; only the
 * explicitly documented historical compatibility branches are disabled.
 */
export function decodeCanonicalReviewDocument(value: unknown, path = 'document'): ReviewDocument {
  return decodeReviewDocument(value, path, 'canonical');
}

/** Decode a canonical tree node without accepting historical spare columns. */
export function decodeCanonicalReviewTreeNode(value: unknown, path = 'node'): ReviewTreeNode {
  return decodeReviewTreeNode(value, path, 'canonical');
}
