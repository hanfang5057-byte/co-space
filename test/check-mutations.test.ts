import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MUTATIONS } from '../scripts/check-mutations.mts';

test('each mutation sample targets one current source location and one behavior case', async () => {
  const ids = new Set<string>();
  for (const sample of MUTATIONS) {
    assert.equal(ids.has(sample.id), false, `duplicate sample id ${sample.id}`);
    ids.add(sample.id);
    assert.equal(sample.layer, 'behavior', `${sample.id} must rely on behavior`);
    assert.notEqual(sample.find, sample.replace, `${sample.id} must change source`);
    const source = await readFile(sample.file, 'utf8');
    const matches = source.split(sample.find).length - 1;
    assert.equal(matches, 1, `${sample.id} target matched ${matches} times in ${sample.file}`);
    const testSource = await readFile(sample.testFile, 'utf8');
    const caseStem = sample.caseMarker ?? sample.caseName.replace(/ \/ (?:en|zh)$/u, '');
    assert.ok(
      testSource.includes(caseStem),
      `${sample.id} case ${JSON.stringify(sample.caseName)} is missing from ${sample.testFile}`,
    );
    assert.ok(sample.expectedPattern.length > 0, `${sample.id} needs an expected assertion`);
  }
  assert.equal(MUTATIONS.filter((sample) => !sample.control).length, 5);
  assert.equal(MUTATIONS.filter((sample) => sample.control).length, 1);
});
