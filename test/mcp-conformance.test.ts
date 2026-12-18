import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import {
  buildCompanionForTests,
  inspectPublishedCatalogs,
  inspectProtocolNegotiation,
  loadConformanceFixture,
  mcpContractRoot,
  runConformanceScenario,
} from './support/mcp-conformance.ts';

buildCompanionForTests();
const fixture = await loadConformanceFixture();

test('MCP conformance fixture scenario ids are unique', () => {
  const ids = fixture.scenarios.map((scenario) => scenario.id);
  assert.equal(new Set(ids).size, ids.length);
});

test('published TypeScript and Rust MCP catalogs match the canonical contract', async () => {
  const contractValue: unknown = JSON.parse(
    await readFile(
      path.join(mcpContractRoot, 'apps/cospace-companion/contract/mcp-contract.json'),
      'utf8',
    ),
  );
  assert.ok(
    typeof contractValue === 'object' &&
      contractValue !== null &&
      !Array.isArray(contractValue) &&
      'catalog' in contractValue,
  );
  const expected = contractValue.catalog;
  const { typescript, rust } = await inspectPublishedCatalogs();
  assert.deepEqual(typescript, expected);
  assert.deepEqual(rust, expected);
  assert.deepEqual(typescript, rust);
});

test('TypeScript and Rust negotiate every published MCP protocol revision identically', async () => {
  const contractValue: unknown = JSON.parse(
    await readFile(
      path.join(mcpContractRoot, 'apps/cospace-companion/contract/mcp-contract.json'),
      'utf8',
    ),
  );
  assert.ok(
    typeof contractValue === 'object' &&
      contractValue !== null &&
      !Array.isArray(contractValue) &&
      'protocol' in contractValue &&
      typeof contractValue.protocol === 'object' &&
      contractValue.protocol !== null &&
      'supported' in contractValue.protocol &&
      Array.isArray(contractValue.protocol.supported) &&
      'latest' in contractValue.protocol &&
      typeof contractValue.protocol.latest === 'string',
  );
  const supported = contractValue.protocol.supported.filter(
    (value): value is string => typeof value === 'string',
  );
  const latest = contractValue.protocol.latest;
  const requested = [...supported, '2099-01-01'];
  const { typescript, rust } = await inspectProtocolNegotiation(requested);
  assert.deepEqual(rust, typescript);
  for (const version of supported) assert.equal(typescript[version], version);
  assert.equal(typescript['2099-01-01'], latest);
  assert.equal(rust['2099-01-01'], latest);
});

for (const scenario of fixture.scenarios) {
  test(`MCP conformance: ${scenario.id}`, async () => {
    await runConformanceScenario(scenario);
  });
}
