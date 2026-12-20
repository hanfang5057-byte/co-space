import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { MUTATIONS, classifyMutationRun } from '../scripts/check-mutations.mts';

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

test('only the target case failure with its own expected diagnostic counts as caught', () => {
  const sample = MUTATIONS[0]!;
  const targetOkOtherFail = [
    'TAP version 13',
    `ok 1 - ${sample.caseName}`,
    'not ok 2 - teardown',
    '  ---',
    `  error: '${sample.expectedPattern}'`,
    '  ...',
    '# fail 1',
  ].join('\n');
  assert.equal(
    classifyMutationRun(sample, { status: 1, output: targetOkOtherFail }),
    'unexpected_failure',
  );
  assert.equal(
    classifyMutationRun(sample, { status: 0, output: `ok 1 - ${sample.caseName}\n` }),
    'survived',
  );
  assert.equal(
    classifyMutationRun(sample, {
      status: 0,
      output: `ok 1 - ${sample.caseName} # SKIP Chrome unavailable\n`,
    }),
    'skipped',
  );
  assert.equal(
    classifyMutationRun(sample, { status: 0, output: 'TAP version 13\n1..0\n' }),
    'not_run',
  );
  const wrongDiagnostic = [
    'TAP version 13',
    `not ok 1 - ${sample.caseName}`,
    '  ---',
    "  error: 'some unrelated failure'",
    '  ...',
    'not ok 2 - teardown',
    '  ---',
    `  error: '${sample.expectedPattern}'`,
    '  ...',
  ].join('\n');
  assert.equal(
    classifyMutationRun(sample, { status: 1, output: wrongDiagnostic }),
    'unexpected_failure',
  );
  const closedBlockLog = [
    'TAP version 13',
    `not ok 1 - ${sample.caseName}`,
    '  ---',
    "  error: 'Chromium failed to start'",
    '  ...',
    `  # ${sample.expectedPattern}`,
  ].join('\n');
  assert.equal(
    classifyMutationRun(sample, { status: 1, output: closedBlockLog }),
    'unexpected_failure',
  );
  const stackOnly = [
    'TAP version 13',
    `not ok 1 - ${sample.caseName}`,
    '  ---',
    "  error: 'Chromium failed to start'",
    '  stack: |-',
    `    ${sample.expectedPattern}`,
    '  ...',
  ].join('\n');
  assert.equal(classifyMutationRun(sample, { status: 1, output: stackOnly }), 'unexpected_failure');
  const caught = [
    'TAP version 13',
    `not ok 1 - ${sample.caseName}`,
    '  ---',
    `  error: '${sample.expectedPattern}'`,
    '  ...',
  ].join('\n');
  assert.equal(classifyMutationRun(sample, { status: 1, output: caught }), 'caught');
  const nestedCaught = [
    '    # Subtest: suite',
    `    not ok 1 - ${sample.caseName}`,
    '      ---',
    `      error: '${sample.expectedPattern}'`,
    '      ...',
    '    1..1',
    'not ok 1 - suite',
  ].join('\n');
  assert.equal(classifyMutationRun(sample, { status: 1, output: nestedCaught }), 'caught');
});
