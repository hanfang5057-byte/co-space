/**
 * Generate the cross-language MCP contract from its TypeScript authority.
 *
 * The canonical tool contract lives in
 * `packages/transport-mcp/tool-contract.ts`. This script exercises the real
 * TypeScript MCP server for protocol/catalog facts and projects the same
 * contract into:
 *
 * - apps/cospace-companion/contract/mcp-contract.json
 * - apps/cospace-companion/src/mcp_contract_generated.rs
 *
 * Usage:
 *   node scripts/generate-mcp-contract.mts           # rewrite derived files
 *   node scripts/generate-mcp-contract.mts --check   # fail on drift, write nothing
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { SkillCatalog, memorySkillFiles } from '@modelcontextprotocol/server/ext/skills';
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { cospaceReviewSkill } from '../packages/agent-contract/src/index.ts';
import { REVIEW_ERROR_CODES } from '../packages/diagnostics/src/index.ts';
import {
  MCP_KERNEL_BRIDGE_MAX_ARGUMENTS,
  MCP_KERNEL_BRIDGE_VERSION,
  MCP_KERNEL_METHODS,
} from '../packages/transport-mcp/kernel-bridge.ts';
import { createMcpServer } from '../packages/transport-mcp/server.ts';
import type { ReviewToolService } from '../packages/transport-mcp/service.ts';
import {
  MCP_DEFAULT_CASE_SENSITIVE,
  MCP_DEFAULT_LIMIT,
  MCP_DEFAULT_SUGGESTION_STATUS,
  MCP_MAX_BATCH_ITEMS,
  MCP_MAX_BATCH_TEXT_LENGTH,
  MCP_MAX_COMMENT_IDS,
  MCP_MAX_COMMENT_STATUS_LENGTH,
  MCP_MAX_CURSOR_LENGTH,
  MCP_MAX_EXPLANATION_LENGTH,
  MCP_MAX_ID_LENGTH,
  MCP_MAX_LIMIT,
  MCP_MAX_PATH_LENGTH,
  MCP_MAX_QUERY_LENGTH,
  MCP_MAX_RANGE_UNITS,
  MCP_MAX_SAFE_INTEGER,
  MCP_MIN_BATCH_ITEMS,
  MCP_MIN_LIMIT,
  MCP_TOOL_DEFINITIONS,
} from '../packages/transport-mcp/tool-contract.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const contractPath = path.join(root, 'apps/cospace-companion/contract/mcp-contract.json');
const rustPath = path.join(root, 'apps/cospace-companion/src/mcp_contract_generated.rs');
const checkOnly = process.argv.includes('--check');

const unused = async (): Promise<never> => {
  throw new Error('Tool registry generation does not execute tools');
};
const service: ReviewToolService = {
  createDocument: unused,
  readDocument: unused,
  readCollaboration: unused,
  getTreeSnapshot: unused,
  listSuggestions: unused,
  propose: unused,
  proposeBatch: unused,
};

async function captureCatalog(serverVersion: string) {
  const skillCatalog = await SkillCatalog.load(
    memorySkillFiles({ 'cospace-review/SKILL.md': cospaceReviewSkill() }),
  );
  const server = createMcpServer(service, {
    serverVersion,
    skillCatalog,
  });
  const client = new Client({ name: 'mcp-contract-generator', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const capabilities = client.getServerCapabilities();
    const instructions = client.getInstructions();
    const serverInfo = client.getServerVersion();
    const listed = await client.listTools();
    if (!capabilities || instructions === undefined || !serverInfo) {
      throw new Error('The TypeScript MCP server did not publish its catalog');
    }
    return { serverInfo, capabilities, instructions, tools: listed.tools };
  } finally {
    await client.close().catch(() => {});
    await server.close().catch(() => {});
  }
}

const rustString = (value: string): string => JSON.stringify(value);
const rustArray = (values: readonly string[]): string =>
  values.length === 0
    ? '&[]'
    : `&[\n${values.map((value) => `    ${rustString(value)},`).join('\n')}\n]`;

interface RenderedMcpContract {
  contractText: string;
  rustText: string;
  toolCount: number;
  protocolCount: number;
}

/** Deterministically project the canonical source contract into both outputs. */
export async function renderMcpContractArtifacts(version?: string): Promise<RenderedMcpContract> {
  const serverVersion =
    version ??
    (await import('../release/cospace-companion-version.json', { with: { type: 'json' } })).default
      .version;
  const catalog = await captureCatalog(serverVersion);
  const buildDefaults = {
    limit: {
      value: MCP_DEFAULT_LIMIT,
      min: MCP_MIN_LIMIT,
      max: MCP_MAX_LIMIT,
      appliesTo: ['space_document_find', 'space_folder_list', 'space_comment_list'],
    },
    caseSensitive: {
      value: MCP_DEFAULT_CASE_SENSITIVE,
      appliesTo: ['space_document_find'],
    },
    suggestionStatus: {
      value: MCP_DEFAULT_SUGGESTION_STATUS,
      appliesTo: ['space_suggestion_list'],
    },
  } as const;

  const contract = {
    schemaVersion: 1,
    authority: 'packages/transport-mcp/tool-contract.ts',
    protocol: {
      latest: LATEST_PROTOCOL_VERSION,
      supported: [...SUPPORTED_PROTOCOL_VERSIONS],
    },
    catalog,
    defaults: buildDefaults,
    limits: {
      maxIdLength: MCP_MAX_ID_LENGTH,
      maxPathLength: MCP_MAX_PATH_LENGTH,
      maxQueryLength: MCP_MAX_QUERY_LENGTH,
      maxCursorLength: MCP_MAX_CURSOR_LENGTH,
      maxCommentStatusLength: MCP_MAX_COMMENT_STATUS_LENGTH,
      maxCommentIds: MCP_MAX_COMMENT_IDS,
      maxExplanationLength: MCP_MAX_EXPLANATION_LENGTH,
      maxBatchTextLength: MCP_MAX_BATCH_TEXT_LENGTH,
      minBatchItems: MCP_MIN_BATCH_ITEMS,
      maxBatchItems: MCP_MAX_BATCH_ITEMS,
      maxRangeUnits: MCP_MAX_RANGE_UNITS,
      maxSafeInteger: MCP_MAX_SAFE_INTEGER,
    },
    toolSemantics: Object.fromEntries(
      MCP_TOOL_DEFINITIONS.map((definition) => [
        definition.name,
        {
          outputSchema: z.toJSONSchema(definition.outputSchema),
        },
      ]),
    ),
    errors: {
      envelope: {
        code: 'string',
        faultDomain: ['core', 'edge', 'external', 'unknown'],
        message: 'string',
        details: 'object',
      },
      safeCodes: [...REVIEW_ERROR_CODES.safe],
      unknownCode: 'INTERNAL',
    },
    kernelBridge: {
      version: MCP_KERNEL_BRIDGE_VERSION,
      maxArguments: MCP_KERNEL_BRIDGE_MAX_ARGUMENTS,
      methods: [...MCP_KERNEL_METHODS],
    },
  };
  const contractText = `${JSON.stringify(contract, null, 2)}\n`;
  const rustText = [
    '// Generated by scripts/generate-mcp-contract.mts from',
    '// packages/transport-mcp/tool-contract.ts and the live TypeScript MCP catalog.',
    '// Do not edit by hand: run `npm run generate:mcp-contract` instead.',
    '#![allow(dead_code)]',
    '',
    `pub(crate) const SUPPORTED_MCP_PROTOCOLS: &[&str] = ${rustArray(contract.protocol.supported)};`,
    `pub(crate) const LATEST_MCP_PROTOCOL_VERSION: &str = ${rustString(contract.protocol.latest)};`,
    `pub(crate) const KERNEL_BRIDGE_VERSION: u32 = ${contract.kernelBridge.version};`,
    `pub(crate) const KERNEL_BRIDGE_MAX_ARGUMENTS: usize = ${contract.kernelBridge.maxArguments};`,
    `pub(crate) const DEFAULT_LIMIT: u64 = ${buildDefaults.limit.value};`,
    `pub(crate) const MIN_LIMIT: u64 = ${buildDefaults.limit.min};`,
    `pub(crate) const MAX_LIMIT: u64 = ${buildDefaults.limit.max};`,
    `pub(crate) const DEFAULT_CASE_SENSITIVE: bool = ${buildDefaults.caseSensitive.value};`,
    `pub(crate) const DEFAULT_SUGGESTION_STATUS: &str = ${rustString(buildDefaults.suggestionStatus.value)};`,
    `pub(crate) const MAX_ID_LENGTH: usize = ${contract.limits.maxIdLength};`,
    `pub(crate) const MAX_PATH_LENGTH: usize = ${contract.limits.maxPathLength};`,
    `pub(crate) const MAX_QUERY_LENGTH: usize = ${contract.limits.maxQueryLength};`,
    `pub(crate) const MAX_CURSOR_LENGTH: usize = ${contract.limits.maxCursorLength};`,
    `pub(crate) const MAX_COMMENT_STATUS_LENGTH: usize = ${contract.limits.maxCommentStatusLength};`,
    `pub(crate) const MAX_COMMENT_IDS: usize = ${contract.limits.maxCommentIds};`,
    `pub(crate) const MAX_EXPLANATION_LENGTH: usize = ${contract.limits.maxExplanationLength};`,
    `pub(crate) const MAX_BATCH_TEXT_LENGTH: usize = ${contract.limits.maxBatchTextLength};`,
    `pub(crate) const MIN_BATCH_ITEMS: usize = ${contract.limits.minBatchItems};`,
    `pub(crate) const MAX_BATCH_ITEMS: usize = ${contract.limits.maxBatchItems};`,
    `pub(crate) const MAX_RANGE_UNITS: usize = ${contract.limits.maxRangeUnits};`,
    `pub(crate) const MAX_SAFE_INTEGER: u64 = ${contract.limits.maxSafeInteger};`,
    `pub(crate) const TOOL_NAMES: &[&str] = ${rustArray(catalog.tools.map((tool) => tool.name))};`,
    '',
  ].join('\n');
  return {
    contractText,
    rustText,
    toolCount: catalog.tools.length,
    protocolCount: contract.protocol.supported.length,
  };
}

export const MCP_CONTRACT_RELATIVE_PATH = 'apps/cospace-companion/contract/mcp-contract.json';
export const MCP_RUST_CONSTANTS_RELATIVE_PATH =
  'apps/cospace-companion/src/mcp_contract_generated.rs';

/** Report stale generated outputs; empty means both files match the authority. */
export function validateMcpContractArtifacts(
  actualContract: string | null,
  actualRust: string | null,
  expected: Pick<RenderedMcpContract, 'contractText' | 'rustText'>,
): string[] {
  return [
    ...(actualContract === expected.contractText ? [] : [MCP_CONTRACT_RELATIVE_PATH]),
    ...(actualRust === expected.rustText ? [] : [MCP_RUST_CONSTANTS_RELATIVE_PATH]),
  ];
}

async function main(): Promise<void> {
  const rendered = await renderMcpContractArtifacts();
  if (checkOnly) {
    const [actualContract, actualRust] = await Promise.all([
      readFile(contractPath, 'utf8').catch(() => null),
      readFile(rustPath, 'utf8').catch(() => null),
    ]);
    const stale = validateMcpContractArtifacts(actualContract, actualRust, rendered);
    if (stale.length > 0) {
      console.error(
        `mcp-contract: derived file(s) are stale: ${stale.join(', ')}; run \`npm run generate:mcp-contract\``,
      );
      process.exit(1);
    }
    console.log(
      `mcp-contract: ${rendered.toolCount} tools, ${rendered.protocolCount} protocol revisions, and bridge contract are current`,
    );
  } else {
    await writeFile(contractPath, rendered.contractText, 'utf8');
    await writeFile(rustPath, rendered.rustText, 'utf8');
    console.log(
      `mcp-contract: wrote ${rendered.toolCount} tools to ${path.relative(root, contractPath)} and ${path.relative(root, rustPath)}`,
    );
  }
}

if (import.meta.main) await main();
