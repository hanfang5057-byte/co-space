import type { ReviewStorage } from './model.ts';

/**
 * Review storage contract v2.
 *
 * Version 2 adds required semantics, not methods:
 * - a directory (tree) write refuses to run when any stored row cannot be
 *   parsed by the current rules, instead of rewriting a partial tree;
 * - deleting a document removes its document-scoped collaboration instructions
 *   in the same commit;
 * - saving document-scoped instructions for a missing document fails;
 * - an omitted tree revision means "no precondition", identically on every
 *   backend;
 * - a transaction result is JSON-serializable; `undefined` is stored as `null`.
 */
export const REVIEW_STORAGE_CONTRACT = Object.freeze({
  version: 2,
  methods: Object.freeze([
    'readDocument',
    'listDocuments',
    'readTree',
    'readInstructions',
    'transactDocument',
    'transactTree',
    'transactInstructions',
  ]),
});

export function assertReviewStorage<T extends ReviewStorage>(storage: T): T {
  if (
    !storage ||
    typeof storage !== 'object' ||
    REVIEW_STORAGE_CONTRACT.methods.some(
      (method) => typeof (storage as Record<string, unknown>)[method] !== 'function',
    )
  ) {
    throw new TypeError(
      `Review storage adapter must implement contract v${REVIEW_STORAGE_CONTRACT.version}`,
    );
  }
  return storage;
}
