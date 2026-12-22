import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { createDependencyCheck, moduleSource } from './lib/architecture-dependencies.mts';
import { createTypeScriptSourceProgram } from './lib/typescript-source-program.mts';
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

export interface BoundaryVerification {
  violations: string[];
  integrationCount: number;
}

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

export async function verifyAdapterBoundaries(
  root: string,
  overlay: ReadonlyMap<string, string> = new Map(),
): Promise<BoundaryVerification> {
  const overrides = new Map<string, string>();
  for (const [file, source] of overlay)
    overrides.set(file.replaceAll('\\', '/').replace(/^\.\//u, ''), source);
  const readText = async (file: string): Promise<string> =>
    overrides.get(file.replaceAll('\\', '/')) ?? readFile(path.join(root, file), 'utf8');
  const readJson = async (file: string): Promise<unknown> => JSON.parse(await readText(file));

  const sourceCache = new Map<string, Promise<Array<[string, string]>>>();
  function sourceFiles(relative: string): Promise<Array<[string, string]>> {
    const cached = sourceCache.get(relative);
    if (cached) return cached;
    const pending = (async () => {
      const found = new Map<string, string | null>();
      async function visit(directory: string): Promise<void> {
        for (const entry of await readdir(path.join(root, directory), { withFileTypes: true })) {
          if (['node_modules', 'dist', 'target'].includes(entry.name) || entry.name.startsWith('.'))
            continue;
          const child = path.join(directory, entry.name);
          if (entry.isDirectory()) await visit(child);
          else if (moduleSource.test(entry.name) || entry.name.endsWith('.css'))
            found.set(child.replaceAll('\\', '/'), path.join(root, child));
        }
      }
      await visit(relative);
      const prefix = `${relative.replaceAll('\\', '/').replace(/\/$/u, '')}/`;
      for (const file of overrides.keys()) {
        if (!file.startsWith(prefix)) continue;
        const name = path.posix.basename(file);
        if (moduleSource.test(name) || name.endsWith('.css')) found.set(file, null);
      }
      return Promise.all(
        [...found].map(async ([file, diskPath]) => {
          const source =
            diskPath === null ? overrides.get(file)! : await readFile(diskPath, 'utf8');
          return [file, source] as [string, string];
        }),
      );
    })();
    sourceCache.set(relative, pending);
    return pending;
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
  const normalizedReviewApiSources = reviewApiSources.map(([file, source]) => ({
    file: file.replaceAll('\\', '/'),
    source,
  }));
  const normalizedTypedServiceSources = typedServiceSources.map(([file, source]) => ({
    file: file.replaceAll('\\', '/'),
    source,
  }));
  const architectureSources = new Map<string, string>();
  for (const { file, source } of [
    ...normalizedReviewApiSources,
    ...normalizedTypedServiceSources,
    ...domainStorageSources,
  ])
    architectureSources.set(file, source);
  const architectureProgram = createTypeScriptSourceProgram(
    [...architectureSources].map(([file, source]) => ({ file, source })),
    root,
  );
  assertDomainStorageArchitecture(domainStorageSources, root, architectureProgram);
  assertTypedServiceArchitecture(normalizedTypedServiceSources, root, architectureProgram);
  assertReviewApiArchitecture(normalizedReviewApiSources, root, architectureProgram);
  assertDocumentSessionArchitecture(normalizedReviewApiSources, root, architectureProgram);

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
  assert.ok(
    workspaces.includes('packages/host-api'),
    'shared host API must be a workspace package',
  );
  assert.ok(workspaces.includes('packages/review-core'));
  assert.ok(workspaces.includes('packages/storage-sqlite'));
  assert.ok(workspaces.includes('packages/storage-indexeddb'));
  assert.ok(workspaces.includes('packages/profile'));

  const [dshEntry, dshRuntime, browserWorker, sqliteStorage, indexedDbStorage] = await Promise.all([
    readText('adapters/dsh/index.ts'),
    readText('adapters/dsh/server/local-space.ts'),
    readText('apps/browser-extension/background.ts'),
    readText('packages/storage-sqlite/src/review-storage.ts'),
    readText('packages/storage-indexeddb/index.ts'),
  ]);
  assert.match(dshEntry, /createToolSpecs\(runtime\.toolService/);
  assert.match(dshEntry, /registerReviewCard\(ctx,\s*\{\s*space:\s*\{/);
  assert.doesNotMatch(dshEntry, /kernel\.decideBatch/);
  assert.doesNotMatch(dshEntry, /runtime\.ensure\(\)/);
  assert.match(await readText('adapters/dsh/client/index.tsx'), /reviewApi\s*:\s*createReviewApi/);
  assert.match(dshRuntime, /new ReviewKernel\(storage/);
  assert.doesNotMatch(dshRuntime, /SpaceService|CollaborationStore|local-server-client/);
  assert.match(browserWorker, /const reviewStorage = new IndexedDbReviewStorage/);
  assert.match(browserWorker, /new ReviewKernel\(reviewStorage\)/);
  assert.match(
    await readText('apps/browser-extension/review-entry.tsx'),
    /reviewApi: createReviewApi/,
  );
  assert.match(sqliteStorage, /assertReviewStorage\(this\)/);
  assert.match(indexedDbStorage, /transactDocument/);
  assert.match(await readText('packages/adapter-contract/src/review-api.ts'), /REVIEW_API_METHODS/);
  // The retired Node Companion reference, its build entry and its capture-only
  // adapters must not return to product source.
  for (const retired of [
    'apps/agent-co-space',
    'apps/browser-extension/mcp-entry.mts',
    'apps/browser-extension/mcp-service.ts',
  ]) {
    assert.equal(
      existsSync(path.join(root, retired)),
      false,
      `retired Node Companion path must not remain: ${retired}`,
    );
  }
  if (existsSync(path.join(root, 'test')))
    assert.doesNotMatch(
      await readText('apps/cospace-companion/contract/contract.json'),
      /apps\/agent-co-space|dist\/mcp-entry/,
      'fixed Companion contract fixture must not reference the removed Node build',
    );
  // Retired relational services live only in test support; product packages and
  // published entries must never import or ship those historical fixtures.
  const legacyFixtures = [
    'space-service.ts',
    'space-repository.ts',
    'collaboration-store.ts',
    'comments.ts',
    'review-core.ts',
  ];
  for (const file of legacyFixtures) {
    assert.equal(
      existsSync(path.join(root, 'packages/storage-sqlite/src', file)),
      false,
      `legacy fixture ${file} must not remain in product source`,
    );
    if (existsSync(path.join(root, 'test')))
      assert.equal(
        existsSync(path.join(root, 'test/support/legacy-sqlite', file)),
        true,
        `legacy fixture ${file} must remain in test support`,
      );
  }
  const legacyImport =
    /(?:test\/support|legacy-sqlite|space-service|space-repository|collaboration-store|review-core\.ts|from\s+['"]\.\/comments)/u;
  for (const file of [
    'packages/storage-sqlite/src/review-storage.ts',
    'packages/storage-sqlite/src/kernel-migration.ts',
    'packages/storage-sqlite/src/migrations/index.ts',
    'adapters/dsh/index.ts',
    'adapters/dsh/server/local-space.ts',
    'apps/browser-extension/background.ts',
  ]) {
    assert.doesNotMatch(
      await readText(file),
      legacyImport,
      `${file} must not depend on retired SQLite service fixtures`,
    );
  }
  // The kernel runs in Node, a Chrome service worker and two storage backends at
  // once. The rule lives in `lib/kernel-purity.mts` so its counterexamples can be
  // exercised by the test suite too.
  for (const [file, source] of await sourceFiles('packages/review-core/src'))
    assertKernelPurity(file, source);
  const controllerSource = await readText('packages/review-ui/src/document-session-controller.ts');
  assert.match(
    controllerSource,
    // The hook must take the change feed from the shared Review API, never from a
    // host-specific channel of its own.
    /review\.subscribeChanges\b/,
  );
  assert.doesNotMatch(controllerSource, /adapter\.core|adapter\.changes|chrome\.runtime|window\./);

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

  // Module imports are already governed by `createDependencyCheck` below. These
  // checks only cover host names and protocol/CSS prefixes that are not module
  // specifiers, so the dependency rule exists once.
  const violations: string[] = [];
  const boundaries: Array<[string, RegExp]> = [
    ['packages/host-api/src', /\b(?:Cordis|DSH|DeepSeek)\b/i],
    ['packages/transport-mcp', /\b(?:Cordis|DSH|DeepSeek)\b/i],
    ['packages/transport-http', /\b(?:Cordis|DSH|DeepSeek)\b/i],
    ['packages/review-ui/src', /dsh-resource:|--dsw-alias-|\b(?:Cordis|DSH|DeepSeek)\b/i],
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
      if (forbidden.test(boundarySource))
        violations.push(`${file.replaceAll('\\', '/')} crosses its host-neutral package boundary`);
    }
  }

  const checkDependencies = createDependencyCheck(root);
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

  return { violations, integrationCount: integrationDeclarations.length };
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  assert.ok(
    args.length === 0 || (args.length === 2 && args[0] === '--root'),
    'Usage: verify-adapter-boundaries.mts [--root <workspace>]',
  );
  const root = path.resolve(args[1] ?? path.join(import.meta.dirname, '..'));
  const { violations, integrationCount } = await verifyAdapterBoundaries(root);
  if (violations.length) {
    console.error(violations.join('\n'));
    process.exitCode = 1;
  } else {
    console.log(
      `Verified ${integrationCount} integration declaration(s) and host-neutral core, service API, transports, and UI boundaries.`,
    );
  }
}
