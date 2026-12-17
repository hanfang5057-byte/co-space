import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createDependencyCheck, moduleSource } from './lib/architecture-dependencies.mts';
import { assertDomainStorageArchitecture } from './lib/domain-architecture.mts';
import { assertKernelPurity } from './lib/kernel-purity.mts';
import { assertReviewApiArchitecture } from './lib/review-api-architecture.mts';
import { assertTypedServiceArchitecture } from './lib/typed-service-architecture.mts';
import { assertDocumentSessionArchitecture } from './lib/document-session-architecture.mts';
import {
  HOST_CAPABILITIES,
  resolveAdapterCapabilities,
} from '../packages/adapter-contract/src/index.ts';
import type { AdapterDeclaration, HostCapability } from '../packages/adapter-contract/src/index.ts';

const args = process.argv.slice(2);
assert.ok(
  args.length === 0 || (args.length === 2 && args[0] === '--root'),
  'Usage: verify-adapter-boundaries.mts [--root <workspace>]',
);
const root = path.resolve(args[1] ?? path.join(import.meta.dirname, '..'));
const readJson = async (file: string): Promise<unknown> =>
  JSON.parse(await readFile(path.join(root, file), 'utf8'));
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function parseAdapterDeclaration(value: unknown): AdapterDeclaration {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.version !== 'string')
    throw new TypeError('Invalid adapter declaration');
  if (value.contractVersion !== 2 || !Array.isArray(value.capabilities))
    throw new TypeError('Invalid adapter contract version or capabilities');
  const capabilities: HostCapability[] = value.capabilities.map((capability) => {
    if (typeof capability !== 'string' || !HOST_CAPABILITIES.includes(capability as HostCapability))
      throw new TypeError('Unknown adapter capability');
    return capability as HostCapability;
  });
  return { id: value.id, version: value.version, contractVersion: 2, capabilities };
}

async function sourceFiles(relative: string): Promise<Array<[string, string]>> {
  const found: string[] = [];
  async function visit(directory: string): Promise<void> {
    for (const entry of await readdir(path.join(root, directory), { withFileTypes: true })) {
      if (['node_modules', 'dist', 'target'].includes(entry.name) || entry.name.startsWith('.'))
        continue;
      const child = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(child);
      else if (moduleSource.test(entry.name) || entry.name.endsWith('.css')) found.push(child);
    }
  }
  await visit(relative);
  return Promise.all(
    found.map(async (file) => [file, await readFile(path.join(root, file), 'utf8')]),
  );
}

const reviewApiSources = (
  await Promise.all([
    sourceFiles('packages/adapter-contract/src'),
    sourceFiles('packages/host-api/src'),
    sourceFiles('packages/review-ui/src'),
    sourceFiles('packages/transport-http'),
    sourceFiles('apps/browser-extension'),
    sourceFiles('adapters/dsh'),
  ])
).flat();
const typedServiceSources = (
  await Promise.all([
    sourceFiles('packages/transport-mcp'),
    sourceFiles('packages/host-api'),
    sourceFiles('adapters/dsh'),
    sourceFiles('apps/browser-extension'),
  ])
)
  .flat()
  .filter(([file]) => /\.(?:[cm]?ts)$/u.test(file));
const domainStorageSources = (
  await Promise.all([
    sourceFiles('packages/storage-sqlite/src'),
    sourceFiles('packages/storage-indexeddb'),
  ])
)
  .flat()
  .filter(([file]) => /\.(?:[cm]?ts)$/u.test(file))
  .map(([file, source]) => ({ file, source }));
assertDomainStorageArchitecture(domainStorageSources, root);
assertTypedServiceArchitecture(
  typedServiceSources.map(([file, source]) => ({
    file: file.replaceAll('\\', '/'),
    source,
  })),
  root,
);
assertReviewApiArchitecture(
  reviewApiSources.map(([file, source]) => ({ file: file.replaceAll('\\', '/'), source })),
  root,
);
assertDocumentSessionArchitecture(
  reviewApiSources.map(([file, source]) => ({ file: file.replaceAll('\\', '/'), source })),
  root,
);

const rootManifestValue = await readJson('package.json');
if (
  !isRecord(rootManifestValue) ||
  !Array.isArray(rootManifestValue.workspaces) ||
  !rootManifestValue.workspaces.every((item) => typeof item === 'string')
)
  throw new TypeError('Invalid root workspace manifest');
const workspaces = rootManifestValue.workspaces;
assert.ok(
  workspaces.includes('packages/adapter-contract'),
  'adapter contract must be a workspace package',
);
assert.ok(workspaces.includes('packages/host-api'), 'shared host API must be a workspace package');
assert.ok(workspaces.includes('packages/review-core'));
assert.ok(workspaces.includes('packages/storage-sqlite'));
assert.ok(workspaces.includes('packages/storage-indexeddb'));
assert.ok(workspaces.includes('packages/profile'));
assert.ok(!workspaces.includes('apps/desktop'));
assert.ok(!workspaces.includes('apps/local-server'));
assert.ok(!workspaces.includes('packages/local-runtime'));
assert.ok(
  !JSON.stringify(rootManifestValue).toLowerCase().includes('workbuddy-connector'),
  'removed WorkBuddy Connector must not remain in current workspace configuration',
);

const [dshEntry, dshRuntime, browserWorker, sqliteStorage, indexedDbStorage] = await Promise.all([
  readFile(path.join(root, 'adapters/dsh/index.ts'), 'utf8'),
  readFile(path.join(root, 'adapters/dsh/server/local-space.ts'), 'utf8'),
  readFile(path.join(root, 'apps/browser-extension/background.ts'), 'utf8'),
  readFile(path.join(root, 'packages/storage-sqlite/src/review-storage.ts'), 'utf8'),
  readFile(path.join(root, 'packages/storage-indexeddb/index.ts'), 'utf8'),
]);
assert.match(dshEntry, /createToolSpecs\(runtime\.toolService/);
assert.match(dshEntry, /registerReviewCard\(ctx,\s*\{\s*space:\s*\{/);
assert.match(dshEntry, /runtime\.ensure\(\)/);
assert.match(dshEntry, /kernel\.decideBatch/);
assert.match(
  await readFile(path.join(root, 'adapters/dsh/client/index.tsx'), 'utf8'),
  /reviewApi\s*:\s*createReviewApi/,
);
assert.match(dshRuntime, /new ReviewKernel\(storage/);
assert.doesNotMatch(dshRuntime, /SpaceService|CollaborationStore|local-server-client/);
assert.match(browserWorker, /const reviewStorage = new IndexedDbReviewStorage/);
assert.match(browserWorker, /new ReviewKernel\(reviewStorage\)/);
assert.match(
  await readFile(path.join(root, 'apps/browser-extension/review-entry.tsx'), 'utf8'),
  /reviewApi: createReviewApi/,
);
assert.match(sqliteStorage, /assertReviewStorage\(this\)/);
assert.match(indexedDbStorage, /transactDocument/);
for (const product of ['adapters', 'apps']) {
  for (const [file, source] of await sourceFiles(product)) {
    assert.doesNotMatch(
      source,
      /(?:from\s*|import\s*\()["'][^"']*storage-sqlite\/src\/(?:space-service|space-repository|review-core|comments)\.ts["']|\bnew\s+SpaceService\b/,
      `${file} must use the shared ReviewKernel runtime instead of legacy SQLite services`,
    );
  }
}
assert.match(
  await readFile(path.join(root, 'packages/adapter-contract/src/review-api.ts'), 'utf8'),
  /REVIEW_API_METHODS/,
);
// The kernel runs in Node, a Chrome service worker and two storage backends at
// once. The rule lives in `lib/kernel-purity.mts` so its counterexamples can be
// exercised by the test suite too.
for (const [file, source] of await sourceFiles('packages/review-core/src'))
  assertKernelPurity(file, source);
assert.match(
  await readFile(path.join(root, 'packages/review-ui/src/document-session-controller.ts'), 'utf8'),
  // The hook must take the change feed from the shared Review API, never from a
  // host-specific channel of its own.
  /review\.subscribeChanges\b/,
);
assert.doesNotMatch(
  await readFile(path.join(root, 'packages/review-ui/src/document-session-controller.ts'), 'utf8'),
  /adapter\.core|adapter\.changes|chrome\.runtime|window\./,
);

const adapterEntries = await readdir(path.join(root, 'adapters'), { withFileTypes: true });
const adapterDirectories = adapterEntries
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name);
const adapterIds = new Set();
const integrationDeclarations = [
  ...adapterDirectories.map((directory) => ({
    directory,
    file: `adapters/${directory}/adapter.json`,
  })),
];
for (const { directory, file } of integrationDeclarations) {
  const declaration = parseAdapterDeclaration(await readJson(file));
  assert.equal(declaration.id, directory, `${file} id must match its adapter directory`);
  assert.ok(!adapterIds.has(declaration.id), `duplicate adapter id ${declaration.id}`);
  adapterIds.add(declaration.id);
  const resolved = resolveAdapterCapabilities(declaration, declaration.capabilities);
  assert.deepEqual(
    [...resolved.available].sort(),
    [...new Set(declaration.capabilities)].sort(),
    `${file} declares only known contract capabilities`,
  );
}

const boundaries: Array<[string, RegExp]> = [
  [
    'packages/host-api/src',
    /(?:from\s*|import\s*\()["'][^"']*adapters\/|\b(?:Cordis|DSH|DeepSeek)\b/i,
  ],
  [
    'packages/transport-mcp',
    /(?:from\s*|import\s*\()["'][^"']*adapters\/|\b(?:Cordis|DSH|DeepSeek)\b/i,
  ],
  [
    'packages/transport-http',
    /(?:from\s*|import\s*\()["'][^"']*adapters\/|\b(?:Cordis|DSH|DeepSeek)\b/i,
  ],
  [
    'packages/review-ui/src',
    /(?:from\s*|import\s*\()["'][^"']*(?:adapters\/|transport-(?:http|mcp))|dsh-resource:|--dsw-alias-|\b(?:Cordis|DSH|DeepSeek)\b/i,
  ],
];

for (const [directory, forbidden] of boundaries) {
  for (const [file, source] of await sourceFiles(directory)) {
    // Agent attribution values are persisted as review metadata; naming an
    // agent does not create a dependency on its host integration.
    const boundarySource = source
      .replace(/const\s+agentTypes\s*=\s*new\s+Set\(\[[^\]]+\]\);/, '')
      .replace(/author:\s*z\.enum\(\[[^\]]+\]\)/g, 'author')
      .replace(
        /\[['"]workbuddy['"],\s*['"]claude['"],\s*['"]codex['"],\s*['"]deepseek['"],\s*['"]glm['"]\]/gi,
        'agentTypes',
      )
      .replace(/'agent\.deepseek':\s*'DeepSeek'/g, '')
      .replace(/deepseekAvatar|\.\/assets\/avatars\/deepseek\.png/g, 'agentAvatar')
      .replace(/DeepSeek/gi, 'AgentName')
      .replace(/\.is-agent-deepseek/gi, '.is-agent');
    assert.doesNotMatch(
      boundarySource,
      forbidden,
      `${file} crosses its host-neutral package boundary`,
    );
  }
}

const allowed: Record<string, string[]> = {
  // `agents` holds the label shape and the known-Agent list; it has no host,
  // transport or storage dependency, so the neutral packages may share it.
  agents: [],
  brand: [],
  id: [],
  'skill-install': [],
  diagnostics: ['id'],
  'agent-contract': [],
  'review-core': ['agents', 'id'],
  'storage-sqlite': ['diagnostics', 'id', 'review-core'],
  'storage-indexeddb': ['review-core'],
  profile: [],
  'adapter-contract': ['agent-contract'],
  'host-api': ['adapter-contract', 'id', 'review-core'],
  locales: [],
  'review-ui': ['adapter-contract', 'agents', 'brand', 'diagnostics', 'id', 'locales'],
  'transport-http': ['adapter-contract', 'diagnostics', 'id'],
  'transport-mcp': [
    'adapter-contract',
    'agent-contract',
    'agents',
    'diagnostics',
    'id',
    'review-core',
  ],
};
const violations: string[] = [];
const checkDependencies = createDependencyCheck(root, allowed, { 'review-ui': ['review-core'] });
for (const directory of ['packages', 'adapters', 'apps']) {
  for (const [file, source] of await sourceFiles(directory)) {
    if (!moduleSource.test(file)) continue;
    try {
      checkDependencies(file.replaceAll('\\', '/'), source);
    } catch (error) {
      if (!(error instanceof assert.AssertionError)) throw error;
      violations.push(error.message);
    }
  }
}

if (violations.length) {
  console.error(violations.join('\n'));
  process.exitCode = 1;
} else {
  console.log(
    `Verified ${integrationDeclarations.length} integration declaration(s) and host-neutral core, service API, transports, and UI boundaries.`,
  );
}
