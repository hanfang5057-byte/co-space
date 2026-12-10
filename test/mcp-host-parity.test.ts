/**
 * Prove both TypeScript hosts return the same payload for the same call.
 *
 * The DSH plugin registers native tools and the browser Companion serves MCP
 * tools, but both execute the same `createToolSpecs` entries against the same
 * kernel port. This test runs one scenario through both surfaces against one
 * SQLite profile and compares the results, so a host adapter that reshapes a
 * payload fails here instead of in a user's session.
 *
 * The Rust Companion is verified separately, against the MCP surface recorded in
 * `apps/cospace-companion/contract/`; keeping this test green is what makes that
 * recording representative of both hosts.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createMcpServer } from '../packages/transport-mcp/server.ts';
import { createToolSpecs } from '../packages/transport-mcp/handlers.ts';
import { toToolDefinition } from '../adapters/dsh/server/native-tools.ts';
import { SpaceService } from '../packages/storage-sqlite/src/space-service.ts';
import { CollaborationStore } from '../packages/storage-sqlite/src/collaboration-store.ts';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Read the JSON payload out of one MCP tool result. */
function mcpPayload(result: unknown): Record<string, unknown> {
  assert.ok(isRecord(result), 'MCP result must be an object');
  const structured = result.structuredContent;
  if (isRecord(structured)) return structured;
  const content = result.content;
  assert.ok(Array.isArray(content), 'MCP result must carry content');
  const block = content.find(
    (item: unknown): item is { type: 'text'; text: string } =>
      isRecord(item) && item.type === 'text' && typeof item.text === 'string',
  );
  assert.ok(block, 'MCP result must carry a text block');
  const parsed: unknown = JSON.parse(block.text);
  assert.ok(isRecord(parsed), 'MCP text payload must be a JSON object');
  return parsed;
}

test('native DSH tools and the MCP facade return identical payloads', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'cospace-host-parity-'));
  const service = new SpaceService(home);
  const collaboration = new CollaborationStore(home);
  const specs = createToolSpecs(service, collaboration);
  const server = createMcpServer(service, collaboration);
  const client = new Client({ name: 'host-parity', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

  /** Run one call through the DSH native adapter. */
  const nativeCall = async (name: string, args: Record<string, unknown>) => {
    const spec = specs.get(name);
    assert.ok(spec, `missing shared spec for ${name}`);
    const tool = toToolDefinition(name, spec);
    return tool.execute(args);
  };
  /** Run one call through the MCP facade. */
  const mcpCall = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    return { payload: mcpPayload(result), isError: result.isError === true };
  };

  try {
    const content = 'alpha beta gamma\n';
    const created = await nativeCall('space_document_create', {
      text: content,
      operationId: 'parity-create',
    });
    assert.ok(isRecord(created));
    const documentReference = created.reference;
    assert.equal(typeof documentReference, 'string');
    const baseVersion = created.version;
    assert.equal(typeof baseVersion, 'number');

    const calls: { name: string; args: Record<string, unknown> }[] = [
      { name: 'space_document_read', args: { id: documentReference } },
      {
        name: 'space_document_find',
        args: { docId: documentReference, version: baseVersion, query: 'gamma' },
      },
      { name: 'space_folder_list', args: {} },
      { name: 'space_comment_list', args: { docId: documentReference } },
      {
        name: 'space_suggest',
        args: {
          docId: documentReference,
          baseVersion,
          from: 6,
          to: 10,
          expected: 'beta',
          replacement: 'BETA',
          operationId: 'parity-suggest',
        },
      },
      { name: 'space_suggestion_list', args: { docId: documentReference } },
    ];

    for (const { name, args } of calls) {
      const nativeResult = await nativeCall(name, args);
      const { payload, isError } = await mcpCall(name, args);
      assert.equal(isError, false, `${name} must succeed through MCP`);
      assert.deepEqual(payload, nativeResult, `${name} payloads differ between hosts`);
    }

    // Failures must read the same way even though the hosts surface them
    // differently: native tools throw the public message, MCP returns an envelope.
    const missing = { id: 'space:missing-document' };
    const { payload: failed, isError } = await mcpCall('space_document_read', missing);
    assert.equal(isError, true);
    const error = failed.error;
    assert.ok(isRecord(error));
    const nativeFailure = await nativeCall('space_document_read', missing).then(
      () => null,
      (thrown: unknown) => thrown,
    );
    assert.ok(nativeFailure instanceof Error);
    // The native adapter throws `CODE: message`; MCP returns the same pair as
    // fields, so the text an Agent reads stays identical.
    assert.equal(nativeFailure.message, `${String(error.code)}: ${String(error.message)}`);
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
    await rm(home, { recursive: true, force: true });
  }
});
