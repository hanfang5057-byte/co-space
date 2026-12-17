/**
 * Runtime guards for values crossing the browser MCP native bridge.
 *
 * Review API operations reuse the authoritative contract validators. These
 * schemas cover the proposal/history operations that are intentionally not
 * part of that API, while their TypeScript types remain the Review Kernel
 * domain types.
 */
import { z } from 'zod';
import type {
  Suggestion,
  SuggestionBatchInput,
  SuggestionBatchResult,
  SuggestionInput,
  SuggestionListResult,
  SuggestionProposalResult,
} from '@cospace/review-core';

const suggestionStatus = z.enum(['pending', 'accepted', 'rejected', 'conflicted']);
const suggestionFilter = z.enum(['all', 'pending', 'accepted', 'rejected', 'conflicted']);
const operationId = z.string().min(1);
const nonNegativeInteger = z.number().int().nonnegative();

export const suggestionSchema = z.object({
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
}) satisfies z.ZodType<Suggestion>;

const suggestionFields = {
  docId: z.string().min(1),
  baseVersion: nonNegativeInteger,
  from: nonNegativeInteger,
  to: nonNegativeInteger,
  expected: z.string(),
  replacement: z.string(),
  operationId,
  author: z.string().optional(),
  explanation: z.string().optional(),
};

export const suggestionInputSchema = z.object({
  ...suggestionFields,
  commentId: z.string().min(1).optional(),
}) satisfies z.ZodType<SuggestionInput>;

const batchSuggestionFields = {
  from: nonNegativeInteger,
  to: nonNegativeInteger,
  expected: z.string(),
  replacement: z.string(),
  operationId,
  author: z.string().optional(),
  explanation: z.string().optional(),
};

export const suggestionBatchInputSchema = z.object({
  docId: z.string().min(1),
  baseVersion: nonNegativeInteger,
  suggestions: z.array(z.object(batchSuggestionFields)).min(1).max(50),
  commentId: z.string().min(1).optional(),
}) satisfies z.ZodType<SuggestionBatchInput>;

export const suggestionListResultSchema = z.object({
  id: z.string().min(1),
  version: nonNegativeInteger,
  suggestions: z.array(suggestionSchema),
}) satisfies z.ZodType<SuggestionListResult>;

export const suggestionProposalResultSchema = z.object({
  docId: z.string().min(1),
  id: z.string().min(1),
  version: nonNegativeInteger,
  suggestion: suggestionSchema,
  revision: nonNegativeInteger.optional(),
}) satisfies z.ZodType<SuggestionProposalResult>;

export const suggestionBatchResultSchema = z.object({
  docId: z.string().min(1),
  baseVersion: nonNegativeInteger,
  results: z.array(
    z.object({
      index: nonNegativeInteger,
      operationId,
      success: z.literal(true),
      suggestion: suggestionSchema,
    }),
  ),
  revision: nonNegativeInteger.optional(),
}) satisfies z.ZodType<SuggestionBatchResult>;

export const suggestionFilterSchema = suggestionFilter;
export { operationId as serviceOperationIdSchema };

/** Parse one bridge response against its service operation schema. */
export function parseServiceResult<Value>(schema: z.ZodType<Value>, value: unknown): Value {
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    throw Object.assign(new Error('Review service response does not match its contract'), {
      code: 'INVALID_RESPONSE',
      faultDomain: 'edge',
    });
  }
  return parsed.data;
}
