import type { ReviewKernel } from './kernel.ts';

/** Invoke an Agent kernel operation without reshaping its positional arguments. */
export function dispatchAgentKernelCall(
  kernel: ReviewKernel,
  method: string,
  args: unknown[],
): unknown {
  if (
    ![
      'createDocument',
      'readReviewDocument',
      'readInstructions',
      'getTreeSnapshot',
      'listSuggestions',
      'propose',
      'proposeWithComment',
      'proposeBatchWithComment',
      'readDocument',
    ].includes(method)
  ) {
    throw Object.assign(new Error('Unsupported Agent kernel operation'), {
      code: 'METHOD_NOT_FOUND',
      faultDomain: 'edge',
    });
  }
  const target =
    method === 'readDocument'
      ? 'readReviewDocument'
      : method === 'getTreeSnapshot'
        ? 'readTree'
        : method;
  const methods = kernel as unknown as Record<string, unknown>;
  const handler = methods[target];
  if (typeof handler !== 'function' || !Array.isArray(args) || args.length > 4) {
    throw Object.assign(new Error('Invalid Agent kernel call'), {
      code: 'INVALID_INPUT',
      faultDomain: 'edge',
    });
  }
  return handler.apply(kernel, args);
}
