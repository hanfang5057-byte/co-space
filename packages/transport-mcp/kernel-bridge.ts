/** Private browser MCP-to-extension bridge contract. This is transport only. */
export const MCP_KERNEL_BRIDGE_VERSION = 1;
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
]);
import { dispatchAgentKernelCall } from '../../packages/review-core/index.ts';
import type { ReviewKernel } from '../../packages/review-core/src/kernel.ts';

export function packKernelArguments(args: unknown[]) {
  if (!Array.isArray(args) || args.length > 4)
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
    envelope.kernelArguments.length > 4 ||
    Object.keys(envelope).some((key) => !['kernelBridgeVersion', 'kernelArguments'].includes(key))
  ) {
    throw Object.assign(new Error('Invalid kernel bridge envelope'), {
      code: 'INVALID_INPUT',
      faultDomain: 'edge',
    });
  }
  return envelope.kernelArguments;
}

export function dispatchKernelBridgeCall(kernel: ReviewKernel, method: string, args: unknown[]) {
  return dispatchAgentKernelCall(kernel, method, args);
}
