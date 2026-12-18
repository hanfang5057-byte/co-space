import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import { z } from 'zod';
import {
  MCP_CONTRACT_RELATIVE_PATH,
  MCP_RUST_CONSTANTS_RELATIVE_PATH,
  renderMcpContractArtifacts,
  validateMcpContractArtifacts,
} from '../scripts/generate-mcp-contract.mts';
import { MCP_TOOL_DEFINITIONS } from '../packages/transport-mcp/tool-contract.ts';
import {
  assertPartialMatch,
  assertSameObservable,
  loadConformanceFixture,
  mcpContractRoot,
} from './support/mcp-conformance.ts';

const rendered = await renderMcpContractArtifacts();
const fixture = await loadConformanceFixture();
const findScenario = (id: string) => {
  const scenario = fixture.scenarios.find((candidate) => candidate.id === id);
  assert.ok(scenario, `missing scenario ${id}`);
  return scenario;
};
const findStep = (scenarioId: string, stepId: string) => {
  const step = findScenario(scenarioId).steps.find((candidate) => candidate.id === stepId);
  assert.ok(step, `missing step ${scenarioId}/${stepId}`);
  return step;
};

test('canonical MCP contract deterministically owns schemas, output shapes, defaults, errors, protocol, and bridge', async () => {
  const second = await renderMcpContractArtifacts();
  assert.deepEqual(second, rendered);
  const [actualContract, actualRust] = await Promise.all([
    readFile(path.join(mcpContractRoot, MCP_CONTRACT_RELATIVE_PATH), 'utf8'),
    readFile(path.join(mcpContractRoot, MCP_RUST_CONSTANTS_RELATIVE_PATH), 'utf8'),
  ]);
  assert.deepEqual(
    validateMcpContractArtifacts(actualContract, actualRust, rendered),
    [],
    'run `npm run generate:mcp-contract` to refresh derived files',
  );
  const contract = JSON.parse(rendered.contractText) as {
    catalog: {
      tools: Array<{
        name: string;
        description: string;
        inputSchema: unknown;
        annotations?: unknown;
      }>;
    };
    toolSemantics: Record<string, { outputSchema: unknown }>;
    defaults: {
      limit: { value: number; min: number; max: number };
      caseSensitive: { value: boolean };
      suggestionStatus: { value: string };
    };
    errors: { safeCodes: string[]; unknownCode: string };
    kernelBridge: { version: number; maxArguments: number; methods: string[] };
  };
  assert.deepEqual(
    contract.catalog.tools.map((tool) => tool.name),
    MCP_TOOL_DEFINITIONS.map((definition) => definition.name),
  );
  for (const definition of MCP_TOOL_DEFINITIONS) {
    const published = contract.catalog.tools.find((tool) => tool.name === definition.name);
    assert.ok(published, `published ${definition.name}`);
    assert.equal(published.description, definition.description);
    const expectedInputSchema = z.toJSONSchema(z.object(definition.inputSchema)) as Record<
      string,
      unknown
    >;
    // The MCP SDK omits the top-level default additionalProperties: false from
    // its published tool schema; nested strict objects keep the constraint.
    delete expectedInputSchema.additionalProperties;
    assert.deepEqual(published.inputSchema, expectedInputSchema);
    assert.deepEqual(published.annotations, definition.annotations);
    assert.deepEqual(
      contract.toolSemantics[definition.name]?.outputSchema,
      z.toJSONSchema(definition.outputSchema),
    );
  }
  assert.equal(contract.defaults.limit.value, 50);
  assert.deepEqual([contract.defaults.limit.min, contract.defaults.limit.max], [1, 100]);
  assert.equal(contract.defaults.caseSensitive.value, true);
  assert.equal(contract.defaults.suggestionStatus.value, 'all');
  assert.equal(contract.errors.unknownCode, 'INTERNAL');
  assert.ok(contract.errors.safeCodes.includes('DOCUMENT_NOT_FOUND'));
  assert.deepEqual(contract.kernelBridge, {
    version: 1,
    maxArguments: 4,
    methods: [
      'createDocument',
      'readReviewDocument',
      'readInstructions',
      'getTreeSnapshot',
      'listSuggestions',
      'propose',
      'proposeWithComment',
      'proposeBatchWithComment',
      'readDocument',
    ],
  });
});

test('tampering with either generated MCP contract file is detected by drift checks', () => {
  assert.deepEqual(
    validateMcpContractArtifacts(rendered.contractText, rendered.rustText, rendered),
    [],
  );
  assert.deepEqual(
    validateMcpContractArtifacts(
      rendered.contractText.replace('"schemaVersion": 1', '"schemaVersion": 2'),
      rendered.rustText,
      rendered,
    ),
    [MCP_CONTRACT_RELATIVE_PATH],
  );
  assert.deepEqual(
    validateMcpContractArtifacts(
      rendered.contractText,
      rendered.rustText.replace(
        'pub(crate) const DEFAULT_LIMIT: u64 = 50;',
        'pub(crate) const DEFAULT_LIMIT: u64 = 51;',
      ),
      rendered,
    ),
    [MCP_RUST_CONSTANTS_RELATIVE_PATH],
  );
  // A default-value change in the authority changes the derived output; a
  // checked-in stale output is rejected until regenerated.
  assert.notEqual(
    rendered.contractText,
    rendered.contractText.replace('"value": 50', '"value": 51'),
  );
});

test('behavior gates reject search-order, filter, error-code, output-field, and differential drift', () => {
  const search = findStep('search-pagination', 'find-chinese').expect.equals as {
    items: unknown[];
  };
  assert.throws(() => assertPartialMatch(search, { items: [...search.items].reverse() }));

  const filtered = findStep('comment-filters', 'empty-status-is-wildcard').expect.equals;
  assert.throws(() => assertPartialMatch(filtered, { total: 0, pending: 0, items: [] }));

  const missing = findStep('create-read-folders', 'read-missing-document').expect.error;
  assert.throws(() =>
    assertPartialMatch(missing, {
      code: 'INTERNAL',
      faultDomain: 'core',
      message: 'Document not found',
      details: {},
    }),
  );

  const folderOutput = MCP_TOOL_DEFINITIONS.find(
    (definition) => definition.name === 'space_folder_list',
  )?.outputSchema;
  assert.ok(folderOutput);
  assert.equal(folderOutput.safeParse({ treeRevision: 0, items: [] }).success, true);
  assert.equal(folderOutput.safeParse({ treeRevision: 0 }).success, false);

  assert.doesNotThrow(() =>
    assertSameObservable({ success: true, value: 1 }, { success: true, value: 1 }, 'same'),
  );
  assert.throws(() =>
    assertSameObservable({ success: true, value: 1 }, { success: true, value: 2 }, 'drift'),
  );
});
