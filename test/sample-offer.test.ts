import test from 'node:test';
import assert from 'node:assert/strict';
import { createSampleOfferStore } from '../packages/sample-workspace/src/index.ts';

function memoryStorage() {
  const values = new Map<string, string>();
  return {
    getItem(key: string) {
      return values.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      values.set(key, value);
    },
  };
}

test('the automatic sample is offered once for a local profile', () => {
  const storage = memoryStorage();
  const first = createSampleOfferStore(storage);
  assert.equal(first.sampleOffered(), false);
  first.markSampleOffered();
  assert.equal(first.sampleOffered(), true);

  const reopened = createSampleOfferStore(storage);
  assert.equal(reopened.sampleOffered(), true);
});

test('unavailable preference storage does not crash or repeat the sample in this page', () => {
  const readFailure = {
    getItem() {
      throw new Error('storage disabled');
    },
    setItem() {},
  };
  const readBlocked = createSampleOfferStore(readFailure);
  assert.equal(readBlocked.sampleOffered(), false);
  readBlocked.markSampleOffered();
  assert.equal(readBlocked.sampleOffered(), true);

  const writeFailure = {
    getItem: () => null,
    setItem() {
      throw new Error('quota exceeded');
    },
  };
  const writeBlocked = createSampleOfferStore(writeFailure);
  writeBlocked.markSampleOffered();
  assert.equal(writeBlocked.sampleOffered(), true);
});
