import assert from 'node:assert/strict';
import test from 'node:test';
import {
  E2E_SCENARIOS,
  assertionEvidence,
  buildScenarioReport,
  requiredAssertions,
  scenarioLabel,
  selectScenarios,
  validateScenarioReport,
  type E2EAssertion,
} from '../scripts/lib/companion-e2e-report.mts';

test('e2e scenarios are selectable individually and in canonical order', () => {
  assert.deepEqual(selectScenarios([], {}), [...E2E_SCENARIOS]);
  assert.deepEqual(selectScenarios(['--scenario', 'offline'], {}), ['offline']);
  assert.deepEqual(selectScenarios(['--scenario=suggestions,popup'], {}), ['popup', 'suggestions']);
  assert.deepEqual(selectScenarios([], { COSPACE_E2E_SCENARIO: 'sidebar' }), ['sidebar']);
  assert.deepEqual(selectScenarios(['--scenarios', 'all'], {}), [...E2E_SCENARIOS]);
  assert.equal(scenarioLabel([...E2E_SCENARIOS]), 'all');
  assert.equal(scenarioLabel(['mcp']), 'mcp');
  assert.equal(scenarioLabel(['mcp', 'offline']), 'mcp+offline');
});

test('e2e scenario selection rejects unknown or mixed input', () => {
  assert.throws(() => selectScenarios(['--scenario', 'unknown'], {}), /Unknown scenario/);
  assert.throws(() => selectScenarios(['--scenario'], {}), /Missing scenario/);
  assert.throws(() => selectScenarios(['--scenario', 'all,mcp'], {}), /cannot be combined/);
  assert.throws(() => selectScenarios(['--other'], {}), /Unknown argument/);
});

test('e2e reports index assertions without document content', () => {
  const assertions = [
    { name: 'mcp.create_document', status: 'passed' as const },
    { name: 'offline.extension_offline', status: 'failed' as const },
  ];
  const report = buildScenarioReport('all', 'failed', 'assertion_failed', assertions);
  assert.deepEqual(validateScenarioReport(JSON.parse(JSON.stringify(report))), report);
  assert.equal(report.assertions.length, 2);
  assert.equal(report.evidence.length, 2);
  assert.match(report.evidence[0]?.sha256 ?? '', /^[a-f0-9]{64}$/u);
  assert.deepEqual(report.evidence, assertionEvidence('all', assertions));
  const serialized = JSON.stringify(report);
  assert.equal(serialized.includes('hello from the end-to-end check'), false);
  assert.equal(serialized.includes('http'), false);
});

const passing = (label: string): E2EAssertion[] =>
  (requiredAssertions(label) ?? []).map((name) => ({ name, status: 'passed' }));

const rawReport = (
  scenario: string,
  status: 'passed' | 'failed' | 'blocked',
  assertions: E2EAssertion[],
  evidence = assertionEvidence(scenario, assertions),
) => ({
  version: 1,
  scenario,
  status,
  reason: status === 'passed' ? 'assertions_passed' : 'assertion_failed',
  assertions,
  evidence,
});

test('valid single, multi and all scenario reports are accepted', () => {
  for (const label of ['mcp', 'mcp+offline', 'all', scenarioLabel([...E2E_SCENARIOS])]) {
    const assertions = passing(label);
    assert.ok(assertions.length > 0);
    const report = buildScenarioReport(label, 'passed', 'assertions_passed', assertions);
    assert.deepEqual(validateScenarioReport(JSON.parse(JSON.stringify(report))), report);
  }
  const report = buildScenarioReport('all', 'failed', 'assertion_failed', [
    { name: 'mcp.create_document', status: 'failed' },
  ]);
  assert.deepEqual(validateScenarioReport(JSON.parse(JSON.stringify(report))), report);
  const blocked = buildScenarioReport('popup', 'blocked', 'missing_chromium', [
    { name: 'popup.open', status: 'failed' },
  ]);
  assert.deepEqual(validateScenarioReport(JSON.parse(JSON.stringify(blocked))), blocked);
});

test('e2e report validation rejects unproven passed claims', () => {
  const complete = passing('mcp');
  assert.equal(validateScenarioReport(rawReport('mcp', 'passed', [])), null);
  assert.equal(validateScenarioReport(rawReport('mcp', 'passed', complete.slice(1))), null);
  assert.equal(
    validateScenarioReport(rawReport('mcp', 'passed', [...complete, complete[0]!, complete[1]!])),
    null,
  );
  const failedAssertion: E2EAssertion[] = [
    { name: complete[0]!.name, status: 'failed' },
    ...complete.slice(1),
  ];
  assert.equal(validateScenarioReport(rawReport('mcp', 'passed', failedAssertion)), null);
  const valid = rawReport('mcp', 'passed', complete);
  assert.equal(
    validateScenarioReport({
      ...valid,
      evidence: valid.evidence.map((entry, index) =>
        index === 0 ? { ...entry, sha256: 'f'.repeat(64) } : entry,
      ),
    }),
    null,
  );
  assert.equal(validateScenarioReport(rawReport('all', 'passed', passing('mcp'))), null);
  assert.equal(validateScenarioReport(rawReport('popup+mcp', 'passed', passing('all'))), null);
  assert.equal(validateScenarioReport(rawReport('mcp+mcp', 'passed', complete)), null);
  assert.equal(validateScenarioReport(rawReport('all', 'failed', complete)), null);
});

test('e2e report validation fails closed on malformed fields', () => {
  assert.equal(validateScenarioReport(null), null);
  assert.equal(
    validateScenarioReport({ version: 1, scenario: 'all', status: 'passed', reason: 'ok' }),
    null,
  );
  assert.equal(
    validateScenarioReport({
      version: 1,
      scenario: 'all',
      status: 'passed',
      reason: 'ok',
      assertions: [{ name: 'bad name', status: 'passed' }],
      evidence: [],
    }),
    null,
  );
  assert.equal(
    validateScenarioReport({
      version: 1,
      scenario: 'all',
      status: 'passed',
      reason: 'ok',
      assertions: [],
      evidence: [{ name: 'scenario.json', sha256: 'not-a-digest' }],
    }),
    null,
  );
});
