/** Private browser MCP-to-extension bridge contract. This is transport only. */
import { z } from 'zod';
import { validateReviewApiArgs, type ReviewApiRequestMap } from '@cospace/adapter-contract';
import type {
  ReviewKernel,
  SuggestionBatchInput,
  SuggestionInput,
  SuggestionStatus,
} from '@cospace/review-core';
import {
  suggestionBatchInputSchema,
  suggestionFilterSchema,
  suggestionInputSchema,
} from './service-schema.ts';

export const MCP_KERNEL_BRIDGE_VERSION = 1;
export const MCP_KERNEL_BRIDGE_MAX_ARGUMENTS = 4;
export interface McpKernelBridgeRequestMap {
  createDocument: readonly [input: ReviewApiRequestMap['createDocument']];
  readReviewDocument: readonly [docId: string];
  readInstructions: readonly [scope: 'global' | 'document', docId?: string];
  getTreeSnapshot: readonly [];
  listSuggestions: readonly [docId: string, status?: SuggestionStatus | 'all'];
  propose: readonly [input: SuggestionInput];
  proposeWithComment: readonly [input: SuggestionInput & { commentId: string }];
  proposeBatchWithComment: readonly [input: SuggestionBatchInput];
  readDocument: readonly [docId: string];
}
export type McpKernelBridgeMethod = keyof McpKernelBridgeRequestMap;
export const MCP_KERNEL_METHODS = Object.freeze([
  'createDocument',
  'readReviewDocument',
  'readInstructions',
  'getTreeSnapshot',
  'listSuggestions',
  'propose',
  'proposeWithComment',
  'proposeBatchWithComment',
  'readDocument',
] as const satisfies readonly McpKernelBridgeMethod[]);
export type KernelBridgeTransport = <Method extends McpKernelBridgeMethod>(
  method: Method,
  args: McpKernelBridgeRequestMap[Method],
) => Promise<unknown>;

export function packKernelArguments(args: readonly unknown[]) {
  if (!Array.isArray(args) || args.length > MCP_KERNEL_BRIDGE_MAX_ARGUMENTS)
    throw Object.assign(new Error('Invalid kernel bridge arguments'), {
      code: 'INVALID_INPUT',
      faultDomain: 'edge',
    });
  return { kernelBridgeVersion: MCP_KERNEL_BRIDGE_VERSION, kernelArguments: args };
}

export function unpackKernelArguments(payload: unknown): unknown[] {
  const envelope =
    payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
  if (
    !envelope ||
    envelope.kernelBridgeVersion !== MCP_KERNEL_BRIDGE_VERSION ||
    !Array.isArray(envelope.kernelArguments) ||
    envelope.kernelArguments.length > MCP_KERNEL_BRIDGE_MAX_ARGUMENTS ||
    Object.keys(envelope).some((key) => !['kernelBridgeVersion', 'kernelArguments'].includes(key))
  ) {
    throw Object.assign(new Error('Invalid kernel bridge envelope'), {
      code: 'INVALID_INPUT',
      faultDomain: 'edge',
    });
  }
  return envelope.kernelArguments;
}

function invalidKernelCall(): never {
  throw Object.assign(new Error('Invalid Agent kernel call'), {
    code: 'INVALID_INPUT',
    faultDomain: 'edge',
  });
}

function parseArguments<Value>(schema: z.ZodType<Value>, args: unknown): Value {
  const parsed = schema.safeParse(args);
  if (!parsed.success) invalidKernelCall();
  return parsed.data;
}

/**
 * Execute one versioned private-bridge protocol request.
 *
 * The method string is protocol input, not a business-service lookup. This is
 * the backward-compatible host boundary for existing Companion builds, so an
 * explicit switch maps each accepted wire method to a statically checked
 * Review Kernel call. No caller-controlled property name reaches the kernel.
 */
export function dispatchKernelBridgeCall(
  kernel: ReviewKernel,
  method: unknown,
  args: unknown,
): unknown {
  switch (method) {
    case 'createDocument': {
      const [input] = parseArguments(z.tuple([z.unknown()]), args);
      return kernel.createDocument(validateReviewApiArgs('createDocument', input));
    }
    case 'readReviewDocument':
    case 'readDocument': {
      const [docId] = parseArguments(z.tuple([z.string().min(1)]), args);
      return kernel.readReviewDocument(docId);
    }
    case 'readInstructions': {
      const [scope, docId] = parseArguments(
        z.tuple([z.enum(['global', 'document']), z.string().min(1).optional()]),
        args,
      );
      return kernel.readInstructions(scope, docId);
    }
    case 'getTreeSnapshot':
      parseArguments(z.tuple([]), args);
      return kernel.readTree();
    case 'listSuggestions': {
      const [docId, status] = parseArguments(
        z.tuple([z.string().min(1), suggestionFilterSchema.optional()]),
        args,
      );
      return kernel.listSuggestions(docId, status ?? 'all');
    }
    case 'propose': {
      const [input] = parseArguments(z.tuple([suggestionInputSchema]), args);
      return kernel.propose(input);
    }
    case 'proposeWithComment': {
      const [input] = parseArguments(z.tuple([suggestionInputSchema]), args);
      if (!input.commentId) return invalidKernelCall();
      return kernel.proposeWithComment({ ...input, commentId: input.commentId });
    }
    case 'proposeBatchWithComment': {
      const [input] = parseArguments(z.tuple([suggestionBatchInputSchema]), args);
      return kernel.proposeBatchWithComment(input);
    }
    default:
      throw Object.assign(new Error('Unsupported Agent kernel operation'), {
        code: 'METHOD_NOT_FOUND',
        faultDomain: 'edge',
      });
  }
}
