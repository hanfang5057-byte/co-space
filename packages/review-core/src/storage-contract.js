export const REVIEW_STORAGE_CONTRACT = Object.freeze({
  version: 1,
  methods: Object.freeze([
    'readDocument', 'listDocuments', 'readTree', 'readInstructions',
    'transactDocument', 'transactTree', 'transactInstructions',
  ]),
});

export function assertReviewStorage(storage) {
  if (!storage || REVIEW_STORAGE_CONTRACT.methods.some(method => typeof storage[method] !== 'function')) {
    throw new TypeError(`Review storage adapter must implement contract v${REVIEW_STORAGE_CONTRACT.version}`);
  }
  return storage;
}
