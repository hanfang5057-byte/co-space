const SAMPLE_OFFER_KEY = 'cospace.review.sample-offered.v1';

export interface SampleOfferStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Remember that this local profile has already been offered the sample.
 * Preference storage is best effort: a blocked read must not crash the
 * workbench, and a blocked write still suppresses repeats for this page.
 */
export function createSampleOfferStore(storage?: SampleOfferStorage | null) {
  let offeredInMemory = false;
  return {
    sampleOffered(): boolean {
      if (offeredInMemory) return true;
      try {
        return storage?.getItem(SAMPLE_OFFER_KEY) === '1';
      } catch {
        return false;
      }
    },
    markSampleOffered(): void {
      offeredInMemory = true;
      try {
        storage?.setItem(SAMPLE_OFFER_KEY, '1');
      } catch {
        // The in-memory marker still prevents a loop in this page.
      }
    },
  };
}

/** Resolve browser preference storage without making its absence fatal. */
export function createBrowserSampleOfferStore() {
  let storage: SampleOfferStorage | null = null;
  try {
    if (typeof localStorage !== 'undefined') storage = localStorage;
  } catch {
    // Storage can be unavailable under a blocked origin or private policy.
  }
  return createSampleOfferStore(storage);
}
