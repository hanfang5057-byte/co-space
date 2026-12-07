import type { ReviewStorage } from './model.ts';

export const REVIEW_STORAGE_CONTRACT = Object.freeze({
  version: 1,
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
