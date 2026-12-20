import path from 'node:path';

/**
 * Typed ESLint rules depend on cross-file type information. A per-file content
 * cache can reuse an old pass for an unchanged caller after the imported
 * module's signature changes, so the workspace lint invocation intentionally
 * does not enable ESLint's cache.
 */
export function eslintInvocation(
  root: string,
  files: readonly string[] = ['**/*.{ts,tsx,mts,cts,js,mjs,cjs}'],
): { command: string; args: string[] } {
  return {
    command: process.execPath,
    args: [path.join(root, 'node_modules/eslint/bin/eslint.js'), ...files, '--concurrency', 'auto'],
  };
}
