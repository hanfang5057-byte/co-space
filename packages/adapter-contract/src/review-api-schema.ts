/**
 * The single authoritative Review API contract.
 *
 * Every method's request and response schema is declared here once. Runtime
 * validators and TypeScript request/result maps are inferred from this table;
 * do not restate method lists, request shapes, or response shapes elsewhere.
 */
import { z } from 'zod';

const text = z.string().min(1);
const optionalText = text.optional();
const nullableText = z.string().nullable();
const nonNegativeInteger = z.int().nonnegative();
const optionalNonNegativeInteger = nonNegativeInteger.optional();
const timestamp = z.string();
const optionalTimestamp = timestamp.optional();
const nullableTimestamp = timestamp.nullable().optional();

const emptyRequest = z.strictObject({});

const commentAnchorShape = {
  from: nonNegativeInteger,
  to: nonNegativeInteger,
  version: nonNegativeInteger,
};
const requestCommentAnchor = z.strictObject(commentAnchorShape);
const responseCommentAnchor = z.object(commentAnchorShape);

const suggestionStatus = z.enum(['pending', 'accepted', 'rejected', 'conflicted']);
const commentStatus = z.enum(['pending', 'sending', 'sent', 'failed', 'unknown', 'processed']);
const commentProcessingStatus = z.enum(['pending', 'processed', 'needs_clarification']);

const reviewSuggestionSchema = z.object({
  id: text,
  status: suggestionStatus,
  baseVersion: nonNegativeInteger,
  from: nonNegativeInteger,
  to: nonNegativeInteger,
  expected: z.string(),
  replacement: z.string(),
  order: nonNegativeInteger,
  before: z.string().optional(),
  after: z.string().optional(),
  author: z.string().optional(),
  explanation: z.string().optional(),
  createdAt: nullableTimestamp,
});

const commentSendSummarySchema = z.object({
  id: text,
  docId: text,
  quote: z.string(),
  body: z.string(),
  anchor: responseCommentAnchor,
  stale: z.boolean().optional(),
});

const commentSendStateSchema = z.object({
  operationId: optionalText,
  sessionId: nullableText.optional(),
  status: commentStatus.optional(),
  commentIds: z.array(text).optional(),
  comments: z.array(commentSendSummarySchema).optional(),
  error: nullableText.optional(),
});

const commentProcessingSchema = z.object({
  status: commentProcessingStatus.optional(),
  suggestionIds: z.array(text).optional(),
  suggestions: z.array(z.object({ id: text, status: suggestionStatus })).optional(),
  reason: nullableText.optional(),
  operationId: nullableText.optional(),
  updatedAt: nullableTimestamp,
});

const reviewCommentSchema = z.object({
  id: text,
  docId: optionalText,
  quote: z.string().optional(),
  body: z.string().optional(),
  text: z.string().optional(),
  status: commentStatus,
  requestId: z.string().optional(),
  anchor: responseCommentAnchor.optional(),
  from: optionalNonNegativeInteger,
  to: optionalNonNegativeInteger,
  docVersion: optionalNonNegativeInteger,
  contextBefore: z.string().optional(),
  contextAfter: z.string().optional(),
  context_before: z.string().optional(),
  context_after: z.string().optional(),
  suggestionIds: z.array(text).optional(),
  processing: commentProcessingSchema.optional(),
  send: commentSendStateSchema.optional(),
  createdAt: nullableTimestamp,
  resolved: z.object({ from: nonNegativeInteger, to: nonNegativeInteger }).nullable().optional(),
  stale: z.boolean().optional(),
  author: z
    .object({
      name: z.string().optional(),
      signedIn: z.boolean().optional(),
      avatarUrl: z.string().optional(),
    })
    .optional(),
});

const reviewDocumentSummarySchema = z.object({
  id: text,
  title: text,
  version: nonNegativeInteger,
  revision: optionalNonNegativeInteger,
  pending: optionalNonNegativeInteger,
  createdAt: nullableTimestamp,
  updatedAt: nullableTimestamp,
});

const reviewDocumentSchema = z.object({
  id: text,
  title: text,
  content: z.string(),
  version: nonNegativeInteger,
  revision: optionalNonNegativeInteger,
  createdAt: nullableTimestamp,
  updatedAt: nullableTimestamp,
  suggestions: z.array(reviewSuggestionSchema),
  comments: z.array(reviewCommentSchema),
  editable: z.boolean().optional(),
});

const reviewTreeFolderNodeSchema = z.object({
  id: text,
  kind: z.literal('folder'),
  parentId: nullableText,
  name: text,
  sortOrder: nonNegativeInteger,
  createdAt: timestamp,
  updatedAt: timestamp,
});

const reviewTreeDocumentNodeSchema = z.object({
  id: text,
  kind: z.literal('document'),
  documentId: text,
  parentId: nullableText,
  sortOrder: nonNegativeInteger,
  createdAt: timestamp,
  updatedAt: timestamp,
});

const reviewTreeNodeSchema = z.discriminatedUnion('kind', [
  reviewTreeFolderNodeSchema,
  reviewTreeDocumentNodeSchema,
]);

const reviewTreeSnapshotSchema = z.object({
  documents: z.array(reviewDocumentSummarySchema),
  nodes: z.array(reviewTreeNodeSchema),
  treeRevision: nonNegativeInteger,
});

const imageAssetMimeTypeSchema = z.enum(['image/png', 'image/jpeg', 'image/webp', 'image/gif']);
const imageAssetInfoSchema = z.object({
  id: text,
  ref: text,
  docId: nullableText,
  name: text,
  mimeType: imageAssetMimeTypeSchema,
  size: nonNegativeInteger,
  createdAt: timestamp,
});
const MAX_IMAGE_BASE64_CHARACTERS = 14_000_000;

const reviewInstructionsSchema = z.object({
  scope: z.enum(['global', 'document']).optional(),
  docId: optionalText,
  content: z.string(),
  version: nonNegativeInteger,
  updatedAt: optionalTimestamp,
});

const collaborationResponse = z.object({
  global: reviewInstructionsSchema.nullable(),
  document: reviewInstructionsSchema.nullable(),
});

const createCommentResultSchema = z.object({
  id: text,
  docId: text,
  quote: z.string(),
  body: z.string(),
  text: z.string().optional(),
  anchor: responseCommentAnchor,
  status: commentStatus,
  revision: optionalNonNegativeInteger,
  requestId: optionalText,
  suggestionIds: z.array(text).optional(),
  processing: commentProcessingSchema.optional(),
  createdAt: nullableTimestamp,
});

const decisionChangeSchema = z.object({
  from: nonNegativeInteger,
  to: nonNegativeInteger,
  insertedLength: nonNegativeInteger,
  suggestionOrder: nonNegativeInteger,
});

const saveInstructionsRequest = z.discriminatedUnion('scope', [
  z.strictObject({
    scope: z.literal('global'),
    docId: optionalText,
    content: z.string(),
    baseVersion: nonNegativeInteger,
    operationId: text,
  }),
  z.strictObject({
    scope: z.literal('document'),
    docId: text,
    content: z.string(),
    baseVersion: nonNegativeInteger,
    operationId: text,
  }),
]);

const createDocumentRequest = z.union([
  z.strictObject({
    title: text,
    content: z.never().optional(),
    parentId: nullableText.optional(),
    baseTreeRevision: optionalNonNegativeInteger,
    operationId: text,
  }),
  z.strictObject({
    title: z.never().optional(),
    content: z.string(),
    parentId: nullableText.optional(),
    baseTreeRevision: optionalNonNegativeInteger,
    operationId: text,
  }),
]);

/**
 * The registry itself. The object is not exported: callers use the derived
 * types and validators, so no alternate schema can be injected into execution.
 */
const reviewApiContract = {
  saveImageAsset: {
    request: z.strictObject({
      docId: text,
      name: z.string().max(240).optional(),
      dataBase64: z.string().min(1).max(MAX_IMAGE_BASE64_CHARACTERS),
    }),
    response: imageAssetInfoSchema,
  },
  readImageAsset: {
    request: z.strictObject({ id: text }),
    response: imageAssetInfoSchema.extend({ base64: z.string() }).nullable(),
  },
  listSpaces: {
    request: emptyRequest,
    response: z.array(z.object({ id: text, name: text })),
  },
  listDocuments: {
    request: emptyRequest,
    response: z.array(reviewDocumentSummarySchema),
  },
  getTreeSnapshot: {
    request: emptyRequest,
    response: reviewTreeSnapshotSchema,
  },
  getDocumentSummaries: {
    request: emptyRequest,
    response: z.array(reviewDocumentSummarySchema),
  },
  createFolder: {
    request: z.strictObject({
      id: z.string().optional(),
      parentId: nullableText.optional(),
      name: text,
      baseTreeRevision: nonNegativeInteger,
      operationId: text,
    }),
    response: reviewTreeFolderNodeSchema.extend({
      revision: optionalNonNegativeInteger,
      treeRevision: nonNegativeInteger,
    }),
  },
  moveNode: {
    request: z.strictObject({
      nodeId: text,
      parentId: nullableText.optional(),
      beforeNodeId: nullableText.optional(),
      baseTreeRevision: nonNegativeInteger,
      operationId: text,
    }),
    response: z.object({
      nodeId: text,
      parentId: nullableText,
      revision: optionalNonNegativeInteger,
      treeRevision: nonNegativeInteger,
    }),
  },
  deleteFolder: {
    request: z.strictObject({
      nodeId: text,
      baseTreeRevision: nonNegativeInteger,
      operationId: text,
    }),
    response: z.object({
      nodeId: text,
      deleted: z.literal(true),
      revision: optionalNonNegativeInteger,
      treeRevision: nonNegativeInteger,
    }),
  },
  renameFolder: {
    request: z.strictObject({
      nodeId: text,
      name: text,
      baseTreeRevision: nonNegativeInteger,
      operationId: text,
    }),
    response: z.object({
      nodeId: text,
      name: text,
      revision: optionalNonNegativeInteger,
      treeRevision: nonNegativeInteger,
    }),
  },
  createDocument: {
    request: createDocumentRequest,
    response: z.object({
      id: text,
      title: text,
      content: z.string(),
      version: nonNegativeInteger,
      revision: optionalNonNegativeInteger,
      treeRevision: optionalNonNegativeInteger,
    }),
  },
  initializeFirstRunSample: {
    request: z.strictObject({
      baseTreeRevision: nonNegativeInteger,
      language: z.enum(['zh', 'en']),
    }),
    response: z.object({
      id: text,
      title: text,
      content: z.string(),
      version: nonNegativeInteger,
      treeRevision: nonNegativeInteger,
    }),
  },
  readDocument: {
    request: z.strictObject({ docId: text }),
    response: reviewDocumentSchema.nullable(),
  },
  readCollaboration: {
    request: z.strictObject({ docId: optionalText }),
    response: collaborationResponse,
  },
  saveInstructions: {
    request: saveInstructionsRequest,
    response: z.object({
      scope: z.enum(['global', 'document']),
      docId: optionalText,
      content: z.string(),
      version: nonNegativeInteger,
      updatedAt: timestamp,
    }),
  },
  deleteDocument: {
    request: z.strictObject({
      docId: text,
      baseTreeRevision: optionalNonNegativeInteger,
      operationId: text,
    }),
    response: z.object({
      id: text,
      deleted: z.literal(true),
      revision: optionalNonNegativeInteger,
      treeRevision: nonNegativeInteger,
    }),
  },
  decide: {
    request: z.strictObject({
      docId: text,
      suggestionId: text,
      decision: z.enum(['accept', 'reject']),
      revision: optionalNonNegativeInteger,
      operationId: text,
    }),
    response: z.object({
      id: text,
      status: z.enum(['accepted', 'rejected', 'conflicted', 'already_decided']),
      version: nonNegativeInteger,
      content: z.string().optional(),
      change: decisionChangeSchema.optional(),
      revision: optionalNonNegativeInteger,
      document: reviewDocumentSchema.nullable().optional(),
    }),
  },
  decideBatch: {
    request: z.strictObject({
      docId: text,
      revision: nonNegativeInteger,
      suggestionIds: z
        .array(text)
        .min(1)
        .max(50)
        .refine((ids) => new Set(ids).size === ids.length, 'Suggestion IDs must be unique'),
      operationId: text,
    }),
    response: z.object({
      id: text,
      version: nonNegativeInteger,
      revision: optionalNonNegativeInteger,
      results: z.array(
        z.object({
          id: text,
          status: z.enum(['accepted', 'rejected', 'conflicted', 'already_decided']),
          version: nonNegativeInteger,
          content: z.string().optional(),
          change: decisionChangeSchema.optional(),
        }),
      ),
      document: reviewDocumentSchema.nullable().optional(),
    }),
  },
  updateDocument: {
    request: z.strictObject({
      docId: text,
      baseVersion: nonNegativeInteger,
      content: z.string(),
      operationId: text,
    }),
    response: z.object({
      id: text,
      version: nonNegativeInteger,
      content: z.string(),
      unchanged: z.boolean().optional(),
      revision: optionalNonNegativeInteger,
    }),
  },
  listComments: {
    request: z.strictObject({ docId: text }),
    response: z.array(reviewCommentSchema),
  },
  createComment: {
    request: z.strictObject({
      docId: text,
      quote: z.string(),
      body: text,
      anchor: requestCommentAnchor,
      revision: optionalNonNegativeInteger,
      operationId: optionalText,
    }),
    response: createCommentResultSchema,
  },
  deleteComment: {
    request: z.strictObject({
      docId: text,
      commentId: text,
      revision: optionalNonNegativeInteger,
      operationId: text,
    }),
    response: z.object({
      docId: text,
      deleted: z.literal(true),
      revision: optionalNonNegativeInteger,
    }),
  },
} as const;

export type ReviewApiMethod = keyof typeof reviewApiContract;
export type ReviewApiRequestMap = {
  [K in ReviewApiMethod]: z.output<(typeof reviewApiContract)[K]['request']>;
};
export type ReviewApiResultMap = {
  [K in ReviewApiMethod]: z.output<(typeof reviewApiContract)[K]['response']>;
};

export type ReviewDocumentSummary = z.output<typeof reviewDocumentSummarySchema>;
export type ReviewDocument = z.output<typeof reviewDocumentSchema>;
export type ReviewComment = z.output<typeof reviewCommentSchema>;
export type ReviewSuggestion = z.output<typeof reviewSuggestionSchema>;
export type ReviewTreeSnapshot = z.output<typeof reviewTreeSnapshotSchema>;
export type ReviewCommentResult = z.output<typeof createCommentResultSchema>;
export type ReviewInstructions = z.output<typeof reviewInstructionsSchema>;
export type ReviewImageAsset = z.output<typeof imageAssetInfoSchema>;

/** Runtime method names are derived from the same registry as the types. */
export const REVIEW_API_METHODS = Object.freeze(
  Object.keys(reviewApiContract) as ReviewApiMethod[],
);

const methods: ReadonlySet<string> = new Set(REVIEW_API_METHODS);

export function isReviewApiMethod(method: unknown): method is ReviewApiMethod {
  return typeof method === 'string' && methods.has(method);
}

const eventCursor = optionalNonNegativeInteger;
const eventRuntimeId = z.string().max(128).optional();
const eventBase = {
  cursor: eventCursor,
  runtimeId: eventRuntimeId,
};

const defineReviewChangeEvent = <const Type extends string, const Shape extends z.ZodRawShape>(
  type: Type,
  shape: Shape,
) => ({
  type,
  schema: z.object({ type: z.literal(type), ...shape }),
});

const reviewChangeEventDefinitions = [
  defineReviewChangeEvent('ready', eventBase),
  defineReviewChangeEvent('reset', eventBase),
  defineReviewChangeEvent('changed', {
    documentId: z.string().min(1).max(256),
    revision: optionalNonNegativeInteger,
    cursor: eventCursor,
    kinds: z.array(z.string().max(64)).max(16).optional(),
    deleted: z.boolean().optional(),
    runtimeId: eventRuntimeId,
  }),
  defineReviewChangeEvent('tree.changed', {
    treeRevision: nonNegativeInteger,
    cursor: eventCursor,
    runtimeId: eventRuntimeId,
  }),
] as const;

const reviewChangeEventSchema = z.discriminatedUnion('type', [
  reviewChangeEventDefinitions[0].schema,
  reviewChangeEventDefinitions[1].schema,
  reviewChangeEventDefinitions[2].schema,
  reviewChangeEventDefinitions[3].schema,
]);

/** Derived from the schema, never maintained as a separate hand-written union. */
export type ReviewChangeEvent = z.infer<typeof reviewChangeEventSchema>;
export type ReviewChangeEventType = ReviewChangeEvent['type'];

/** Event names and runtime validation share the definitions above. */
export const REVIEW_CHANGE_EVENT_TYPES: readonly ReviewChangeEventType[] = Object.freeze(
  reviewChangeEventDefinitions.map(({ type }) => type),
);

/**
 * Parse a request without asserting a shape the schema did not prove.
 * The single cast correlates the runtime method key with its mapped schema
 * output; both sides come from `reviewApiContract`.
 */
export function parseReviewApiRequest<K extends ReviewApiMethod>(
  method: K,
  value: unknown,
): ReviewApiRequestMap[K] {
  return reviewApiContract[method].request.parse(value) as ReviewApiRequestMap[K];
}

/** Parse a response and return the schema output, never the raw input. */
export function parseReviewApiResult<K extends ReviewApiMethod>(
  method: K,
  value: unknown,
): ReviewApiResultMap[K] {
  return reviewApiContract[method].response.parse(value) as ReviewApiResultMap[K];
}

/** Return the validated output for a change event, or null when malformed. */
export function parseReviewChangeEvent(value: unknown): ReviewChangeEvent | null {
  const parsed = reviewChangeEventSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}
