import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkCoverage } from '../scripts/lib/test-coverage.mts';

const core = 'packages/review-core/index.ts';
const storage = 'packages/storage-sqlite/src/review-storage.ts';
const baseline = { 'review-core': 80, 'storage-sqlite': 70 };

test('a package cannot mask another package dropping below its branch floor', () => {
  const results = new Map([
    [core, { covered: 79, total: 100 }],
    [storage, { covered: 100, total: 100 }],
  ]);
  assert.deepEqual(checkCoverage([core, storage], results, baseline).failures, [
    'review-core: branch coverage 79.00% is below 80.00%',
  ]);
  results.set(core, { covered: 80, total: 100 });
  assert.deepEqual(checkCoverage([core, storage], results, baseline).failures, []);
});

test('unmeasured sources and empty package reports fail the coverage gate', () => {
  const result = checkCoverage(
    [core, storage],
    new Map([[core, { covered: 90, total: 100 }]]),
    baseline,
  );
  assert.match(
    result.failures.join('\n'),
    /No coverage recorded for packages\/storage-sqlite\/src\/review-storage\.ts/,
  );
  assert.match(result.failures.join('\n'), /storage-sqlite: no measured branches/);
});
