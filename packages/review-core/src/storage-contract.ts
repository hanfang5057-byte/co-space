import type { ReviewStorage } from './model.ts';

/**
 * Review storage contract v6.
 *
 * Required semantics:
 * - every persisted document, suggestion, comment, anchor, send state,
 *   processing state and tree node is produced by the shared domain decoder;
 * - a transaction parses current data, runs its mutator, finishes revision,
 *   treeRevision and placement updates, then validates the final canonical
 *   domain objects before writing any row, operation result or change event.
 *   Validation uses the shared parser's canonical mode: historical aliases,
 *   fallback defaults and derivation are not accepted for current writes.
 *   Nothing validates-then-changes a persisted domain field; invalid writes
 *   roll back with `INVALID_DOMAIN_STATE`;
 * - revision and treeRevision are non-negative safe integers, including after
 *   their transaction increments;
 * - an unreadable row raises `UNSUPPORTED_SCHEMA` from reads instead of
 *   disappearing from a list or masquerading as an absent document;
 * - historical fields are converted in one compatibility boundary and
 *   conflicting aliases are rejected;
 * - a send's commentIds/comments are its immutable recipient snapshot. A
 *   deleted comment is still valid history; the owning live comment and the
 *   snapshot summary identities must remain internally consistent;
 * - processed comments retain delivery-independent history: their send may be
 *   sent, failed, unknown, or absent, but never still sending;
 * - a directory (tree) write refuses to run when any stored row cannot be
 *   parsed by the current rules, instead of rewriting a partial tree;
 * - deleting a document removes its document-scoped collaboration instructions
 *   in the same commit;
 * - saving document-scoped instructions for a missing document fails;
 * - an omitted tree revision means "no precondition", identically on every
 *   backend;
 * - a transaction result is JSON-serializable; `undefined` is stored as `null`;
 * - deletion expires identifiable document operations in the tree transaction.
 *   Their IDs stay reserved and replay reports `OPERATION_EXPIRED`.
 */
export const REVIEW_STORAGE_CONTRACT = Object.freeze({
  version: 6,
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
