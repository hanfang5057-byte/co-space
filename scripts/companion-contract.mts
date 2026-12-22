/**
 * Validate the reviewed, fixed Companion wire-contract fixture.
 *
 * The fixture at `apps/cospace-companion/contract/contract.json` is a checked-in
 * transcript of the public MCP wire contract. The Rust Companion test replays it
 * against a stub browser bridge; this script validates its structure, version,
 * catalog and required coverage without building or executing any old Node
 * reference implementation.
 *
 * Usage:
 *   node scripts/companion-contract.mts [--check]
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixturePath = path.join(root, 'apps/cospace-companion/contract/contract.json');
const contractPath = path.join(root, 'apps/cospace-companion/contract/mcp-contract.json');
const markerPath = path.join(root, 'release/cospace-companion-version.json');

type JsonRecord = Record<string, unknown>;
function isRecord(value: unknown): value is JsonRecord {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function fail(message: string): never {
  throw new Error(`companion-contract: ${message}`);
}
function expectRecord(value: unknown, label: string): JsonRecord {
  if (!isRecord(value)) fail(`${label} must be an object`);
  return value;
}
function expectString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) fail(`${label} must be a non-empty string`);
  return value;
}
function expectArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value) || value.length === 0) fail(`${label} must be a non-empty array`);
  return value;
}
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isRecord(value))
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
      .join(',')}}`;
  return JSON.stringify(value);
}

const rawFixture = await readFile(fixturePath, 'utf8');
const fixture = expectRecord(JSON.parse(rawFixture), 'contract fixture');
const contract = expectRecord(JSON.parse(await readFile(contractPath, 'utf8')), 'MCP contract');
const marker = expectRecord(JSON.parse(await readFile(markerPath, 'utf8')), 'release marker');
if (fixture.schemaVersion !== 1) fail('contract fixture schemaVersion must be 1');
if (rawFixture.includes('apps/agent-co-space') || rawFixture.includes('dist/mcp-entry'))
  fail('contract fixture must not reference the removed Node Companion build');
const metadata = expectRecord(fixture.fixture, 'contract fixture metadata');
if (metadata.kind !== 'reviewed-wire-transcript')
  fail('contract fixture metadata.kind must be reviewed-wire-transcript');
if (metadata.contract !== 'apps/cospace-companion/contract/mcp-contract.json')
  fail('contract fixture metadata.contract must name the generated MCP contract');
if ('reference' in fixture) fail('contract fixture must not carry a build reference');
const version = expectString(marker.version, 'release marker version');
if (!/^\d+\.\d+\.\d+$/.test(version)) fail('release marker version must be stable semver');
const VERSION_PLACEHOLDER = '<companion-version>';

const protocol = expectRecord(contract.protocol, 'MCP contract protocol');
const supported = expectArray(protocol.supported, 'MCP contract protocol.supported').map(
  (value, index) => expectString(value, `protocol.supported[${index}]`),
);
const latest = expectString(protocol.latest, 'MCP contract protocol.latest');
if (!supported.includes(latest)) fail('protocol.latest must be a supported protocol');

const catalog = expectRecord(contract.catalog, 'MCP contract catalog');
const catalogTools = expectArray(catalog.tools, 'MCP contract catalog.tools').map((tool, index) =>
  expectRecord(tool, `catalog.tools[${index}]`),
);
const toolNames = catalogTools.map((tool, index) =>
  expectString(tool.name, `catalog.tools[${index}].name`),
);
if (new Set(toolNames).size !== toolNames.length) fail('catalog tool names must be unique');

type TranscriptEntry = JsonRecord & { readonly label: string };
const transcript: TranscriptEntry[] = expectArray(
  fixture.transcript,
  'contract fixture transcript',
).map((entry, index) => {
  const record = expectRecord(entry, `transcript[${index}]`);
  const label = expectString(record.label, `transcript[${index}].label`);
  const request = expectRecord(record.request, `transcript[${index}].request`);
  expectString(request.method, `transcript[${index}].request.method`);
  expectRecord(request.params, `transcript[${index}].request.params`);
  expectRecord(record.response, `transcript[${index}].response`);
  return { ...record, label } as TranscriptEntry;
});
const labels = transcript.map((entry) => entry.label);
if (new Set(labels).size !== labels.length) fail('transcript labels must be unique');
const entry = (label: string) => {
  const found = transcript.find((candidate) => candidate.label === label);
  if (!found) fail(`missing required transcript entry ${label}`);
  return found;
};
const resultOf = (label: string): JsonRecord => {
  const response = entry(label).response as JsonRecord;
  return expectRecord(response.result, `${label}.response.result`);
};
const errorOf = (label: string): JsonRecord => {
  const response = entry(label).response as JsonRecord;
  return expectRecord(response.error, `${label}.response.error`);
};

for (const protocolVersion of supported) {
  const init = resultOf(`initialize/${protocolVersion}`);
  if (init.protocolVersion !== protocolVersion)
    fail(`initialize/${protocolVersion} negotiated ${String(init.protocolVersion)}`);
  const serverInfo = expectRecord(init.serverInfo, `initialize/${protocolVersion}.serverInfo`);
  if (serverInfo.name !== 'CoSpace' || serverInfo.version !== VERSION_PLACEHOLDER)
    fail(
      `initialize/${protocolVersion}.serverInfo.version must be ${VERSION_PLACEHOLDER} (the Rust replay compares ${version} strictly)`,
    );
}
const fallback = resultOf(`initialize/2099-01-01`);
if (fallback.protocolVersion !== latest) fail(`initialize/2099-01-01 must fall back to ${latest}`);
const init = resultOf('initialize');
const initServerInfo = expectRecord(init.serverInfo, 'initialize.serverInfo');
if (initServerInfo.version !== VERSION_PLACEHOLDER)
  fail(
    `initialize.serverInfo.version must be ${VERSION_PLACEHOLDER} (the Rust replay compares ${version} strictly)`,
  );
if (init.instructions !== catalog.instructions)
  fail('initialize instructions do not match mcp-contract.json');
if (canonical(init.capabilities) !== canonical(catalog.capabilities))
  fail('initialize capabilities do not match mcp-contract.json');

const toolsList = resultOf('tools/list');
const listedTools = expectArray(toolsList.tools, 'tools/list tools').map((tool, index) =>
  expectRecord(tool, `tools/list tools[${index}]`),
);
const listedNames = listedTools.map((tool, index) =>
  expectString(tool.name, `tools/list tools[${index}].name`),
);
if (JSON.stringify(listedNames) !== JSON.stringify(toolNames))
  fail('tools/list tool order and names do not match mcp-contract.json');

for (const label of ['skills/list', 'skills/get', 'resources/list', 'resources/read'])
  resultOf(label);

const successfulTools = new Set<string>();
for (const { request, response } of transcript) {
  const req = request as JsonRecord & { params: JsonRecord };
  if (req.method !== 'tools/call') continue;
  const params = expectRecord(req.params, 'tools/call params');
  const name = expectString(params.name, 'tools/call name');
  const responseResult = (response as JsonRecord).result;
  if (isRecord(responseResult) && responseResult.isError !== true) successfulTools.add(name);
}
for (const name of toolNames)
  if (!successfulTools.has(name)) fail(`missing successful tools/call coverage for ${name}`);

const invalid = resultOf('error/invalid-args');
const invalidText = expectArray(invalid.content, 'error/invalid-args content')[0];
if (
  invalid.isError !== true ||
  !isRecord(invalidText) ||
  typeof invalidText.text !== 'string' ||
  !invalidText.text.startsWith('Input validation error: Invalid arguments for tool')
)
  fail('error/invalid-args must record the MCP input-validation error');
const unknownTool = errorOf('error/unknown-tool');
if (unknownTool.code !== -32602) fail('error/unknown-tool must be JSON-RPC -32602');
const unknownMethod = errorOf('error/unknown-method');
if (unknownMethod.code !== -32601) fail('error/unknown-method must be JSON-RPC -32601');

const bridgeFailure = resultOf('error/bridge-offline');
const bridgeError = expectRecord(
  bridgeFailure.structuredContent,
  'error/bridge-offline result',
).error;
if (!isRecord(bridgeError) || bridgeError.code !== 'EXTENSION_OFFLINE')
  fail('error/bridge-offline must record an EXTENSION_OFFLINE tool failure');
if (bridgeFailure.isError !== true) fail('error/bridge-offline must be an MCP tool error');

const args = process.argv.slice(2);
if (args.some((arg) => arg !== '--check')) fail(`unknown argument ${args.join(' ')}`);
console.log(
  `companion-contract: ${transcript.length} reviewed exchanges cover ${toolNames.length} tools, ${supported.length} protocol revisions, resources, input errors and bridge failures (native replay checks ${version})`,
);
