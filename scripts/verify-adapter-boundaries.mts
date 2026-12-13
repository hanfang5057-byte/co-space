import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import {
  HOST_CAPABILITIES,
  resolveAdapterCapabilities,
} from '../packages/adapter-contract/src/index.ts';
import type { AdapterDeclaration, HostCapability } from '../packages/adapter-contract/src/index.ts';

const root = path.resolve(import.meta.dirname, '..');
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
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const child = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(child);
      else if (/\.(?:js|jsx|ts|tsx|css)$/.test(entry.name)) found.push(child);
    }
  }
  await visit(relative);
  return Promise.all(
    found.map(async (file) => [file, await readFile(path.join(root, file), 'utf8')]),
  );
}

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
assert.match(dshEntry, /createToolSpecs\(runtime\.kernel/);
assert.match(dshEntry, /registerReviewCard\(ctx,\s*\{\s*space:\s*runtime\.kernel/);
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
// once. TypeScript cannot see host globals here because the shared configuration
// enables DOM, Node and Chrome types for the whole workspace, so the kernel keeps
// its own guard.
for (const [file, source] of await sourceFiles('packages/review-core/src')) {
  const specifiers = [
    ...source.matchAll(/\b(?:import|export)\s+(?:type\s+)?(?:[^'"]*?\sfrom\s+)?["']([^"']+)["']/g),
    ...source.matchAll(/\bimport\s*\(\s*["']([^"']+)["']/g),
  ].map((match) => match[1] ?? '');
  for (const specifier of specifiers)
    assert.ok(
      specifier.startsWith('.') || specifier.startsWith('@cospace/'),
      `${file} must stay host- and dependency-neutral: ${specifier}`,
    );
  assert.doesNotMatch(
    source,
    /\b(?:window|localStorage|sessionStorage|chrome)\s*\./,
    `${file} must not read host globals`,
  );
}
assert.match(
  await readFile(path.join(root, 'packages/review-ui/src/use-document-change-sync.ts'), 'utf8'),
  // The hook must take the change feed from the shared Review API, never from a
  // host-specific channel of its own.
  /api\.subscribeChanges\b/,
);
assert.doesNotMatch(
  await readFile(path.join(root, 'packages/review-ui/src/use-document-change-sync.ts'), 'utf8'),
  /adapter\.core|adapter\.changes/,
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

// Parse import/require expressions with esbuild, including re-exports and
// dynamic imports. Resolve workspace aliases and relative paths before checking
// the allowed package graph, so spelling an edge differently cannot bypass it.
const allowed: Record<string, string[]> = {
  // `agents` holds the label shape and the known-Agent list; it has no host,
  // transport or storage dependency, so the neutral packages may share it.
  agents: [],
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
  'transport-http': ['diagnostics', 'id'],
  'transport-mcp': [
    'adapter-contract',
    'agent-contract',
    'agents',
    'diagnostics',
    'id',
    'review-core',
  ],
};
const packageOf = (file: string): string | undefined => {
  const match = file.replaceAll('\\', '/').match(/(?:^|\/)packages\/([^/]+)\//);
  return match?.[1];
};
for (const [name, dependencies] of Object.entries(allowed)) {
  const sources = (await sourceFiles(`packages/${name}`))
    .map(([file]) => file)
    .filter((file) => /\.(?:js|jsx|ts|tsx)$/.test(file) && !file.endsWith('.d.ts'));
  if (!sources.length) continue;
  const result = await build({
    absWorkingDir: root,
    entryPoints: sources,
    bundle: true,
    write: false,
    outdir: '/tmp/cospace-boundary-check',
    metafile: true,
    packages: 'external',
    external: ['*'],
    logLevel: 'silent',
  });
  for (const [file, input] of Object.entries(result.metafile.inputs)) {
    for (const dependency of input.imports) {
      const specifier = dependency.original || dependency.path;
      const alias = specifier.match(/^@cospace\/([^/]+)/)?.[1];
      const resolved = specifier.startsWith('.')
        ? path.resolve(root, path.dirname(file), specifier)
        : '';
      const target = alias || packageOf(resolved);
      const product =
        resolved &&
        path
          .relative(root, resolved)
          .replaceAll('\\', '/')
          .match(/^(?:apps|adapters)\//);
      assert.ok(!product, `${file} imports product or adapter ${specifier}`);
      if (target && target !== name)
        assert.ok(dependencies.includes(target), `${file} imports forbidden package ${specifier}`);
    }
  }
}

console.log(
  `Verified ${integrationDeclarations.length} integration declaration(s) and host-neutral core, service API, transports, and UI boundaries.`,
);
