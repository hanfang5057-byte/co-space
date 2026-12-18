import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { z } from 'zod';
import { toToolDefinition } from '../adapters/dsh/server/native-tools.ts';
import { createToolSpecs } from '../packages/transport-mcp/handlers.ts';
import { createKernelReviewToolService } from '../packages/transport-mcp/kernel-service.ts';
import { MCP_TOOL_DEFINITIONS } from '../packages/transport-mcp/tool-contract.ts';
import { createHarness } from './support/storage.ts';
import {
  loadConformanceFixture,
  maskOpaqueCursors,
  mcpContractRoot,
  runConformanceScenario,
} from './support/mcp-conformance.ts';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

test('P1-01 Unicode string limits count code points in the canonical schema and generated catalog', () => {
  const create = MCP_TOOL_DEFINITIONS.find(
    (definition) => definition.name === 'space_document_create',
  );
  assert.ok(create, 'missing create definition');
  const createSchema = z.object(create.inputSchema);
  const astral = (count: number) => '😀'.repeat(count);
  assert.equal(createSchema.safeParse({ text: '# ok', path: astral(1000) }).success, true);
  const tooLong = createSchema.safeParse({ text: '# no', path: astral(1001) });
  assert.equal(tooLong.success, false);
  if (!tooLong.success) {
    assert.equal(tooLong.error.issues[0]?.path.join('.'), 'path');
    assert.equal(
      tooLong.error.issues[0]?.message,
      'Too big: expected string to have <=1000 characters',
    );
  }
  const suggest = MCP_TOOL_DEFINITIONS.find((definition) => definition.name === 'space_suggest');
  assert.ok(suggest, 'missing suggest definition');
  const suggestSchema = z.object(suggest.inputSchema);
  const base = { docId: 'doc', baseVersion: 0, from: 0, to: 0, expected: '', replacement: 'x' };
  assert.equal(
    suggestSchema.safeParse({ ...base, explanation: 'e\u0301'.repeat(100) }).success,
    true,
  );
  assert.equal(suggestSchema.safeParse({ ...base, explanation: astral(200) }).success, true);
  assert.equal(suggestSchema.safeParse({ ...base, explanation: astral(201) }).success, false);

  const contract: unknown = JSON.parse(
    readFileSync(
      path.join(mcpContractRoot, 'apps/cospace-companion/contract/mcp-contract.json'),
      'utf8',
    ),
  );
  assert.ok(isRecord(contract) && isRecord(contract.catalog));
  const tools = contract.catalog.tools;
  assert.ok(Array.isArray(tools));
  const folder = tools.find((tool) => isRecord(tool) && tool.name === 'space_folder_list');
  assert.ok(isRecord(folder) && isRecord(folder.inputSchema));
  const properties = folder.inputSchema.properties;
  assert.ok(isRecord(properties) && isRecord(properties.limit));
  assert.equal(properties.limit.type, 'integer');
  assert.equal(properties.limit.minimum, 1);
  assert.equal(properties.limit.maximum, 100);
});

test('P1-02 raw numeric JSON fixtures preserve lexical spellings and pass through all real paths', async () => {
  const raw = readFileSync(
    path.join(
      mcpContractRoot,
      'apps/cospace-companion/contract/conformance/10-numeric-json-wire.json',
    ),
    'utf8',
  );
  for (const spelling of ['1.0', '1e0', '0.0', '-0.0', '-1.0', '1.5', '9007199254740991']) {
    assert.ok(raw.includes(spelling), `raw fixture must keep the ${spelling} lexeme`);
  }
  const fixture = await loadConformanceFixture();
  const numeric = fixture.scenarios.find((scenario) => scenario.id === 'numeric-json-wire');
  assert.ok(numeric, 'missing numeric JSON conformance scenario');
  await runConformanceScenario(numeric);
});

test('P1-01/P1-03 Unicode boundaries pass through TypeScript MCP, Rust MCP, and DSH native execution', async () => {
  const fixture = await loadConformanceFixture();
  const unicode = fixture.scenarios.find((scenario) => scenario.id === 'unicode-length-boundaries');
  assert.ok(unicode, 'missing Unicode length conformance scenario');
  await runConformanceScenario(unicode);
});

test('P1-03 DSH native execute validates contract-invalid arguments before any business side effect', async () => {
  const { harness, dispose } = createHarness('SQLite');
  try {
    const service = createKernelReviewToolService(harness.kernel);
    const specs = createToolSpecs(service);
    const nativeTool = (name: string) => {
      const spec = specs.get(name);
      assert.ok(spec, `missing native tool ${name}`);
      return toToolDefinition(name, spec);
    };
    const created = await nativeTool('space_document_create').execute({
      text: 'body',
      operationId: 'audit-dsh-doc',
    });
    assert.ok(isRecord(created) && typeof created.id === 'string');
    const docId = created.id;
    const beforeDocuments = await harness.kernel.listDocuments();
    const beforeSuggestions = await harness.kernel.listSuggestions(docId, 'all');
    const cases: Array<{ name: string; args: Record<string, unknown> }> = [
      { name: 'space_folder_list', args: { limit: 0 } },
      { name: 'space_folder_list', args: { limit: 101 } },
      { name: 'space_document_create', args: { text: 'blocked', operationId: '' } },
      {
        name: 'space_suggest',
        args: {
          docId,
          baseVersion: 0,
          from: 0,
          to: 0,
          expected: '',
          replacement: 'x',
          author: 'Bad',
        },
      },
      { name: 'space_document_find', args: { docId, version: 0 } },
      { name: 'space_suggestion_list', args: { docId, status: 'bogus' } },
      { name: 'space_comment_list', args: { docId, commentIds: 'not-an-array' } },
      {
        name: 'space_suggest_batch',
        args: {
          docId,
          baseVersion: 0,
          suggestions: [
            {
              from: 0,
              to: 0,
              expected: '',
              replacement: 'x',
              commentId: 'not-allowed-in-item',
            },
          ],
        },
      },
      { name: 'space_suggest_batch', args: { docId, baseVersion: 0, suggestions: [] } },
    ];
    for (const { name, args } of cases) {
      await assert.rejects(
        nativeTool(name).execute(args),
        (error: unknown) => {
          assert.ok(error instanceof Error);
          assert.match(
            error.message,
            /^INVALID_INPUT: Input validation error: Invalid arguments for tool /,
          );
          return true;
        },
        `${name} must reject at the DSH native boundary`,
      );
    }
    assert.deepEqual(await harness.kernel.listDocuments(), beforeDocuments);
    assert.deepEqual(await harness.kernel.listSuggestions(docId, 'all'), beforeSuggestions);
    assert.equal(beforeDocuments.length, 1);
    assert.equal(beforeSuggestions?.suggestions.length ?? 0, 0);
  } finally {
    harness.close();
    dispose();
  }
});

test('P2 opaque cursor tokens are excluded from comparison while paged business results remain exact', () => {
  const typescriptPage = {
    items: [{ from: 0, to: 1, text: 'x' }],
    total: 2,
    nextCursor: 'token-from-typescript',
  };
  const rustPage = {
    items: [{ from: 0, to: 1, text: 'x' }],
    total: 2,
    nextCursor: 'token-from-rust',
  };
  assert.deepEqual(maskOpaqueCursors(typescriptPage), maskOpaqueCursors(rustPage));
  assert.notDeepEqual(
    maskOpaqueCursors(typescriptPage),
    maskOpaqueCursors({ ...rustPage, total: 3 }),
  );
  assert.notDeepEqual(
    maskOpaqueCursors(typescriptPage),
    maskOpaqueCursors({
      ...rustPage,
      items: [{ from: 0, to: 1, text: 'y' }],
    }),
  );
});
