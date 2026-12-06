/** Private browser MCP-to-extension bridge contract. This is transport only. */
export const MCP_KERNEL_BRIDGE_VERSION = 1;
export const MCP_KERNEL_METHODS = Object.freeze([
  'createDocument', 'readReviewDocument', 'readInstructions', 'listSuggestions',
  'propose', 'proposeWithComment', 'proposeBatchWithComment', 'readDocument',
]);
import { dispatchAgentKernelCall } from '../../packages/review-core/index.js';

export function packKernelArguments(args) {
  if (!Array.isArray(args) || args.length > 4) throw Object.assign(new Error('Invalid kernel bridge arguments'), { code: 'INVALID_INPUT', faultDomain: 'edge' });
  return { kernelBridgeVersion: MCP_KERNEL_BRIDGE_VERSION, kernelArguments: args };
}

export function unpackKernelArguments(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)
      || payload.kernelBridgeVersion !== MCP_KERNEL_BRIDGE_VERSION
      || !Array.isArray(payload.kernelArguments) || payload.kernelArguments.length > 4
      || Object.keys(payload).some(key => !['kernelBridgeVersion', 'kernelArguments'].includes(key))) {
    throw Object.assign(new Error('Invalid kernel bridge envelope'), { code: 'INVALID_INPUT', faultDomain: 'edge' });
  }
  return payload.kernelArguments;
}

export function dispatchKernelBridgeCall(kernel, method, args) {
  return dispatchAgentKernelCall(kernel, method, args);
}
