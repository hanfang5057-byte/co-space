import {
  documentSummary,
  type ReviewKernel,
  type ReviewStorage,
  type ReviewTree,
} from '../../packages/review-core/index.ts';

/**
 * Present the current ReviewKernel through the method names the MCP tool specs
 * use. Production hosts wrap the same kernel (see the DSH local space); this
 * test seam keeps shell, ownership and HTTP concerns out of tool tests.
 */
export function kernelToolService<TStorage extends ReviewStorage>(kernel: ReviewKernel<TStorage>) {
  return new Proxy({} as ReviewKernel<TStorage> & { getTreeSnapshot(): ReviewTree }, {
    get: (_target, property) => {
      if (property === 'getTreeSnapshot')
        return () => {
          const tree = kernel.readTree() as unknown as ReviewTree;
          return { ...tree, documents: tree.documents.map(documentSummary) };
        };
      const member: unknown = Reflect.get(kernel, property);
      return typeof member === 'function' ? member.bind(kernel) : member;
    },
  });
}
