/**
 * Authoritative cross-language MCP tool contract.
 *
 * TypeScript compiles these Zod shapes into the MCP server's published input
 * schemas. `scripts/generate-mcp-contract.mts` projects the same definitions
 * into the JSON artifact and constants consumed by the Rust Companion. Keep
 * protocol descriptions, validation bounds, defaults, and output shapes here
 * instead of restating them in a second language.
 */
import { z } from 'zod';
import { agentLabelMaxLength, agentLabelPattern } from '../agents/label.generated.ts';
import { TOOL } from '../agent-contract/src/index.ts';

/** Default page size shared by every paginated MCP tool. */
export const MCP_DEFAULT_LIMIT = 50;
/** Smallest accepted page size. */
export const MCP_MIN_LIMIT = 1;
/** Largest accepted page size. */
export const MCP_MAX_LIMIT = 100;
/** Maximum UTF-16 code units returned by a verified document range read. */
export const MCP_MAX_RANGE_UNITS = 100_000;
/** Default case-sensitivity for literal document search. */
export const MCP_DEFAULT_CASE_SENSITIVE = true;
/** Default decision-status filter for suggestion history. */
export const MCP_DEFAULT_SUGGESTION_STATUS = 'all' as const;
/** Maximum identifier / reference length accepted by public tools. */
export const MCP_MAX_ID_LENGTH = 200;
/** Maximum folder path length accepted by document creation. */
export const MCP_MAX_PATH_LENGTH = 1000;
/** Maximum literal search query length. */
export const MCP_MAX_QUERY_LENGTH = 1000;
/** Maximum pagination cursor token length. */
export const MCP_MAX_CURSOR_LENGTH = 1000;
/** Maximum comment status filter length. */
export const MCP_MAX_COMMENT_STATUS_LENGTH = 40;
/** Maximum number of comment IDs accepted by one list call. */
export const MCP_MAX_COMMENT_IDS = 100;
/** Maximum suggestion explanation length. */
export const MCP_MAX_EXPLANATION_LENGTH = 200;
/** Maximum expected/replacement length in one batch item. */
export const MCP_MAX_BATCH_TEXT_LENGTH = 100_000;
/** Minimum batch size for atomic suggestion submission. */
export const MCP_MIN_BATCH_ITEMS = 1;
/** Maximum batch size for atomic suggestion submission. */
export const MCP_MAX_BATCH_ITEMS = 50;
/** JavaScript's largest exactly representable integer, matching JSON number use. */
export const MCP_MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;

const READ_ONLY = Object.freeze({
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
});
export type McpReadOnlyAnnotations = typeof READ_ONLY;

const nonNegativeInteger = z.number().int().nonnegative();
const boundedIdentifier = z.string().min(1).max(MCP_MAX_ID_LENGTH);
// `int().min(1)` already excludes negative values; avoid a redundant
// `nonnegative()` check that would emit two diagnostics for one invalid limit.
const paginationLimit = z.number().int().min(MCP_MIN_LIMIT).max(MCP_MAX_LIMIT).optional();
const operationId = boundedIdentifier
  .optional()
  .describe('Optional idempotency key; reuse it only to replay an uncertain operation.');
const statusFilter = z
  .enum(['all', 'pending', 'accepted', 'rejected', 'conflicted'])
  .optional()
  .describe('Decision status; omit or use "all" for history.');
const agentLabel = z
  .string()
  .max(agentLabelMaxLength)
  .regex(agentLabelPattern)
  .describe('Calling Agent identity; omit to use the session identity.');
const docId = boundedIdentifier.describe('space:<docId> reference or decoded document ID.');
const version = nonNegativeInteger;

export const mcpOperationIdSchema = operationId;
export const mcpStatusFilterSchema = statusFilter;
export const mcpSuggestionStatusSchema = statusFilter;
export const mcpAgentLabelSchema = agentLabel;
export const mcpVersionSchema = version;
export const mcpFromSchema = z.number().int().nonnegative();
export const mcpToSchema = z.number().int().nonnegative();
export const mcpExpectedSchema = z.string();
export const mcpReplacementSchema = z.string();
export const mcpExplanationSchema = z
  .string()
  .max(MCP_MAX_EXPLANATION_LENGTH)
  .optional()
  .describe('Brief reason for this suggestion, up to 200 characters.');
export const mcpCommentIdSchema = boundedIdentifier
  .optional()
  .describe(
    'Optional comment from space_document_read that this suggestion answers; links it and marks the comment processed.',
  );

export const mcpBatchItemSchema = z
  .object({
    operationId,
    from: mcpFromSchema,
    to: mcpToSchema,
    expected: z.string().max(MCP_MAX_BATCH_TEXT_LENGTH),
    replacement: z.string().max(MCP_MAX_BATCH_TEXT_LENGTH),
    explanation: z.string().max(MCP_MAX_EXPLANATION_LENGTH).optional(),
    author: agentLabel.optional(),
  })
  .strict();

const suggestionStatus = z.enum(['pending', 'accepted', 'rejected', 'conflicted']);
const suggestionSchema = z.strictObject({
  id: z.string().min(1),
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
  createdAt: z.string().nullable().optional(),
});
const commentAnchorSchema = z.strictObject({
  from: nonNegativeInteger,
  to: nonNegativeInteger,
  version: nonNegativeInteger,
});
const agentCommentSchema = z.strictObject({
  id: z.string().min(1),
  docId: z.string(),
  quote: z.string(),
  body: z.string(),
  anchor: commentAnchorSchema.nullable(),
  resolved: z.boolean(),
  status: z.string(),
  stale: z.boolean(),
});
const hostLinks = {
  reviewUrl: z.string().optional(),
  documentLink: z.string().optional(),
};
const documentCreateOutput = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  content: z.string(),
  version: nonNegativeInteger,
  revision: nonNegativeInteger.optional(),
  treeRevision: nonNegativeInteger.optional(),
  reference: z.string().min(1),
  path: z.string().nullable(),
  parentId: z.string().nullable(),
  ...hostLinks,
});
const documentReadRangeOutput = z.strictObject({
  docId: z.string().min(1),
  version: nonNegativeInteger,
  from: nonNegativeInteger,
  to: nonNegativeInteger,
  content: z.string(),
  reference: z.string().min(1),
  ...hostLinks,
});
const documentReadOutput = z.strictObject({
  id: z.string().min(1),
  title: z.string().min(1),
  content: z.string(),
  version: nonNegativeInteger,
  revision: nonNegativeInteger.optional(),
  createdAt: z.string().nullable().optional(),
  updatedAt: z.string().nullable().optional(),
  suggestions: z.array(suggestionSchema),
  comments: z.array(agentCommentSchema),
  editable: z.boolean().optional(),
  collaboration: z.strictObject({ instructions: z.string() }),
  reference: z.string().min(1),
  ...hostLinks,
});
const documentFindOutput = z.strictObject({
  docId: z.string().min(1),
  version: nonNegativeInteger,
  items: z.array(
    z.strictObject({
      from: nonNegativeInteger,
      to: nonNegativeInteger,
      text: z.string(),
      contextFrom: nonNegativeInteger,
      contextTo: nonNegativeInteger,
      context: z.string(),
    }),
  ),
  nextCursor: z.string().optional(),
  reference: z.string().min(1),
  ...hostLinks,
});
const folderListOutput = z.strictObject({
  treeRevision: nonNegativeInteger,
  items: z.array(z.strictObject({ id: z.string(), path: z.string() })),
  nextCursor: z.string().optional(),
});
const commentListOutput = z.strictObject({
  docId: z.string().min(1),
  version: nonNegativeInteger,
  total: nonNegativeInteger,
  pending: nonNegativeInteger,
  items: z.array(agentCommentSchema),
  nextCursor: z.string().optional(),
  reference: z.string().min(1),
  ...hostLinks,
});
const suggestionProposalOutput = z.strictObject({
  docId: z.string().min(1),
  id: z.string().min(1),
  version: nonNegativeInteger,
  revision: nonNegativeInteger.optional(),
  suggestion: suggestionSchema,
  reference: z.string().min(1),
  ...hostLinks,
});
const suggestionListOutput = z.strictObject({
  id: z.string().min(1),
  version: nonNegativeInteger,
  suggestions: z.array(suggestionSchema),
  reference: z.string().min(1),
  ...hostLinks,
});
const suggestionBatchOutput = z.strictObject({
  docId: z.string().min(1),
  baseVersion: nonNegativeInteger,
  revision: nonNegativeInteger.optional(),
  results: z.array(
    z.strictObject({
      index: nonNegativeInteger,
      operationId: z.string().min(1),
      success: z.literal(true),
      suggestion: suggestionSchema,
    }),
  ),
  reference: z.string().min(1),
  ...hostLinks,
});

/** Public error envelope produced by MCP tool failures. */
export const mcpErrorEnvelopeSchema = z.strictObject({
  code: z.string().min(1),
  faultDomain: z.enum(['core', 'edge', 'external', 'unknown']),
  message: z.string(),
  details: z.record(z.string(), z.unknown()),
});

export interface McpToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, z.ZodType>;
  readonly annotations?: McpReadOnlyAnnotations;
  readonly outputSchema: z.ZodType;
}

/**
 * Registration order is part of the published `tools/list` response. Handlers
 * attach execution bodies to these definitions; they do not restate shapes.
 */
export const MCP_TOOL_DEFINITIONS: readonly McpToolDefinition[] = [
  {
    name: TOOL.documentCreate,
    description:
      'Create a document from initial CommonMark Markdown. Optionally place it in an existing folder with path or parentId (mutually exclusive); omit both for the root. Returns the generated document ID and space:<id> reference.',
    inputSchema: {
      text: z
        .string()
        .describe(
          'Complete initial Markdown content; include a heading if the document should have a title.',
        ),
      path: z
        .string()
        .max(MCP_MAX_PATH_LENGTH)
        .optional()
        .describe('Slash-separated existing folder path, for example "项目/周报"; omit for root.'),
      parentId: boundedIdentifier.optional().describe('Exact folder ID; alternative to path.'),
      operationId,
    },
    outputSchema: documentCreateOutput,
  },
  {
    name: TOOL.documentRead,
    annotations: READ_ONLY,
    description:
      'Read the specified document’s accepted Markdown, current version, pending suggestions, and comments. Pass from/to together with version to read a verified UTF-16 source range. Use space_suggestion_list to inspect suggestion decisions.',
    inputSchema: {
      id: boundedIdentifier,
      from: nonNegativeInteger
        .optional()
        .describe('Range start (UTF-16); requires to and version.'),
      to: nonNegativeInteger.optional().describe('Range end; requires from and version.'),
      version: version.optional().describe('Version to verify; required with from/to.'),
    },
    outputSchema: z.union([documentReadOutput, documentReadRangeOutput]),
  },
  {
    name: TOOL.documentFind,
    annotations: READ_ONLY,
    description:
      'Find literal non-overlapping matches in the specified accepted document at the given version. Returns absolute UTF-16 offsets and bounded context.',
    inputSchema: {
      docId,
      version,
      query: z.string().min(1).max(MCP_MAX_QUERY_LENGTH),
      caseSensitive: z.boolean().optional(),
      limit: paginationLimit,
      cursor: z.string().max(MCP_MAX_CURSOR_LENGTH).optional(),
    },
    outputSchema: documentFindOutput,
  },
  {
    name: TOOL.folderList,
    annotations: READ_ONLY,
    description:
      'List folder paths and IDs in the document tree. Paths use "/" between folder names and are case-sensitive. Use a path with space_document_create; omit path to create at the root.',
    inputSchema: {
      limit: paginationLimit,
      cursor: z.string().max(MCP_MAX_CURSOR_LENGTH).optional(),
    },
    outputSchema: folderListOutput,
  },
  {
    name: TOOL.commentList,
    annotations: READ_ONLY,
    description:
      'List comments in the specified document. Omit commentIds to include all comments; optionally filter by IDs or status. Results are paginated. Reading alone does not authorize processing comments.',
    inputSchema: {
      docId,
      commentIds: z.array(boundedIdentifier).max(MCP_MAX_COMMENT_IDS).optional(),
      status: z.string().max(MCP_MAX_COMMENT_STATUS_LENGTH).optional(),
      limit: paginationLimit,
      cursor: z.string().max(MCP_MAX_CURSOR_LENGTH).optional(),
    },
    outputSchema: commentListOutput,
  },
  {
    name: TOOL.suggest,
    description:
      'Submit one suggestion replacing the expected Markdown source in the given UTF-16 range. Use an empty expected string for insertion and an empty replacement for deletion. The source version and expected text must match. Optionally associate the suggestion with a comment using commentId.',
    inputSchema: {
      docId,
      baseVersion: version,
      from: mcpFromSchema,
      to: mcpToSchema,
      expected: mcpExpectedSchema,
      replacement: mcpReplacementSchema,
      explanation: mcpExplanationSchema,
      author: agentLabel.optional(),
      commentId: mcpCommentIdSchema,
      operationId,
    },
    outputSchema: suggestionProposalOutput,
  },
  {
    name: TOOL.suggestionList,
    annotations: READ_ONLY,
    description:
      'List suggestions for a document with their decision status (pending, accepted, rejected, conflicted). Optionally filter by status or suggestionId.',
    inputSchema: {
      docId,
      status: statusFilter,
      suggestionId: z
        .union([z.number().int().positive(), boundedIdentifier])
        .optional()
        .describe('Return only this suggestion.'),
    },
    outputSchema: suggestionListOutput,
  },
  {
    name: TOOL.suggestBatch,
    description:
      'Submit multiple suggestions atomically: all are committed together or none are. Optionally associate the batch with one comment using commentId.',
    inputSchema: {
      docId,
      baseVersion: version,
      commentId: boundedIdentifier
        .optional()
        .describe(
          'Optional comment this batch answers; successful suggestions are associated with it.',
        ),
      suggestions: z.array(mcpBatchItemSchema).min(MCP_MIN_BATCH_ITEMS).max(MCP_MAX_BATCH_ITEMS),
    },
    outputSchema: suggestionBatchOutput,
  },
];

/** Normalize an MCP client-reported name into the same session author shape as Rust. */
export function normalizeMcpSessionAuthor(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  let normalized = '';
  for (const character of raw.trim()) {
    const code = character.codePointAt(0) ?? 0;
    if (
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57) ||
      character === '-'
    )
      normalized += character.toLowerCase();
    else if (character === ' ' || character === '_' || character === '.') normalized += '-';
  }
  normalized = normalized.replace(/^-+|-+$/gu, '');
  return agentLabelPattern.test(normalized) ? normalized : undefined;
}
