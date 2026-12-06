import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { build } from 'esbuild';
import { resolveAdapterCapabilities } from '../packages/adapter-contract/src/index.js';

const root = path.resolve(import.meta.dirname, '..');
const readJson = async file => JSON.parse(await readFile(path.join(root, file), 'utf8'));

async function sourceFiles(relative) {
  const found = [];
  async function visit(directory) {
    for (const entry of await readdir(path.join(root, directory), { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
      const child = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(child);
      else if (/\.(?:js|jsx|ts|tsx|css)$/.test(entry.name)) found.push(child);
    }
  }
  await visit(relative);
  return Promise.all(found.map(async file => [file, await readFile(path.join(root, file), 'utf8')]));
}

const rootManifest = await readJson('package.json');
assert.ok(rootManifest.workspaces.includes('packages/adapter-contract'), 'adapter contract must be a workspace package');
assert.ok(rootManifest.workspaces.includes('packages/host-api'), 'shared host API must be a workspace package');
assert.ok(rootManifest.workspaces.includes('packages/review-core'));
assert.ok(rootManifest.workspaces.includes('packages/storage-sqlite'));
assert.ok(rootManifest.workspaces.includes('packages/storage-indexeddb'));
assert.ok(rootManifest.workspaces.includes('packages/profile'));
assert.ok(!rootManifest.workspaces.includes('apps/desktop'));
assert.ok(!rootManifest.workspaces.includes('apps/local-server'));
assert.ok(!rootManifest.workspaces.includes('packages/local-runtime'));
assert.ok(!JSON.stringify(rootManifest).toLowerCase().includes('workbuddy-connector'), 'removed WorkBuddy Connector must not remain in current workspace configuration');

const [dshEntry, dshRuntime, browserWorker, sqliteStorage, indexedDbStorage] = await Promise.all([
  'adapters/dsh/index.js', 'adapters/dsh/server/local-space.js',
  'apps/browser-extension/background.js', 'packages/storage-sqlite/src/review-storage.js',
  'packages/storage-indexeddb/index.js',
].map(file => readFile(path.join(root, file), 'utf8')));
assert.match(dshEntry, /createToolSpecs\(runtime\.kernel/);
assert.match(dshEntry, /registerReviewCard\(ctx,\{space:runtime\.kernel\}\)/);
assert.match(await readFile(path.join(root,'adapters/dsh/client/index.jsx'),'utf8'), /reviewApi:createReviewApi/);
assert.match(dshRuntime, /new ReviewKernel\(storage/);
assert.doesNotMatch(dshRuntime, /SpaceService|CollaborationStore|local-server-client/);
assert.match(browserWorker, /new ReviewKernel\(new IndexedDbReviewStorage/);
assert.match(await readFile(path.join(root,'apps/browser-extension/review-entry.jsx'),'utf8'), /reviewApi: createReviewApi/);
assert.match(sqliteStorage, /assertReviewStorage\(this\)/);
assert.match(indexedDbStorage, /transactDocument/);
assert.match(await readFile(path.join(root,'packages/adapter-contract/src/review-api.js'),'utf8'), /REVIEW_API_METHODS/);
assert.match(await readFile(path.join(root,'packages/review-ui/src/use-document-change-sync.js'),'utf8'), /reviewApi\?\.subscribeChanges/);
assert.doesNotMatch(await readFile(path.join(root,'packages/review-ui/src/use-document-change-sync.js'),'utf8'), /adapter\.core|adapter\.changes/);

const adapterEntries = await readdir(path.join(root, 'adapters'), { withFileTypes: true });
const adapterDirectories = adapterEntries.filter(entry => entry.isDirectory()).map(entry => entry.name);
const adapterIds = new Set();
const integrationDeclarations = [
  ...adapterDirectories.map(directory => ({ directory, file: `adapters/${directory}/adapter.json` })),
];
for (const { directory, file } of integrationDeclarations) {
  const declaration = await readJson(file);
  assert.equal(declaration.id, directory, `${file} id must match its adapter directory`);
  assert.ok(!adapterIds.has(declaration.id), `duplicate adapter id ${declaration.id}`);
  adapterIds.add(declaration.id);
  const resolved = resolveAdapterCapabilities(declaration, declaration.capabilities);
  assert.deepEqual([...resolved.available].sort(), [...new Set(declaration.capabilities)].sort(), `${file} declares only known contract capabilities`);
}

const boundaries = [
  ['packages/host-api/src', /(?:from\s*|import\s*\()["'][^"']*adapters\/|\b(?:Cordis|DSH|DeepSeek)\b/i],
  ['packages/transport-mcp', /(?:from\s*|import\s*\()["'][^"']*adapters\/|\b(?:Cordis|DSH|DeepSeek)\b/i],
  ['packages/transport-http', /(?:from\s*|import\s*\()["'][^"']*adapters\/|\b(?:Cordis|DSH|DeepSeek)\b/i],
  ['packages/review-ui/src', /(?:from\s*|import\s*\()["'][^"']*(?:adapters\/|transport-(?:http|mcp))|dsh-resource:|--dsw-alias-|\b(?:Cordis|DSH|DeepSeek)\b/i],
];

for (const [directory, forbidden] of boundaries) {
  for (const [file, source] of await sourceFiles(directory)) {
    // Agent attribution values are persisted as review metadata; naming an
    // agent does not create a dependency on its host integration.
    const boundarySource = source
      .replace(/const\s+agentTypes\s*=\s*new\s+Set\(\[[^\]]+\]\);/, '')
      .replace(/author:\s*z\.enum\(\[[^\]]+\]\)/g, 'author')
      .replace(/\[['"]workbuddy['"],\s*['"]claude['"],\s*['"]codex['"],\s*['"]deepseek['"],\s*['"]glm['"]\]/gi, 'agentTypes')
      .replace(/'agent\.deepseek':\s*'DeepSeek'/g, '')
      .replace(/deepseekAvatar|\.\/assets\/avatars\/deepseek\.png/g, 'agentAvatar')
      .replace(/DeepSeek/gi, 'AgentName')
      .replace(/\.is-agent-deepseek/gi, '.is-agent');
    assert.doesNotMatch(boundarySource, forbidden, `${file} crosses its host-neutral package boundary`);
  }
}

// Parse import/require expressions with esbuild, including re-exports and
// dynamic imports. Resolve workspace aliases and relative paths before checking
// the allowed package graph, so spelling an edge differently cannot bypass it.
const allowed = {
  'diagnostics': [],
  'agent-contract': [],
  'review-core': [],
  'storage-sqlite': ['diagnostics', 'review-core'],
  'storage-indexeddb': [],
  'profile': [],
  'adapter-contract': ['agent-contract'],
  'host-api': ['adapter-contract', 'review-core'],
  'review-ui': ['adapter-contract', 'brand', 'diagnostics'],
  'transport-http': ['diagnostics'],
  'transport-mcp': ['agent-contract', 'diagnostics', 'review-core'],
};
const packageOf = file => {
  const match = file.replaceAll('\\', '/').match(/(?:^|\/)packages\/([^/]+)\//);
  return match?.[1];
};
for (const [name, dependencies] of Object.entries(allowed)) {
  const sources = (await sourceFiles(`packages/${name}`)).map(([file]) => file).filter(file => /\.(?:js|jsx|ts|tsx)$/.test(file) && !file.endsWith('.d.ts'));
  if (!sources.length) continue;
  const result = await build({ absWorkingDir: root, entryPoints: sources, bundle: true, write: false, outdir: '/tmp/cospace-boundary-check', metafile: true, packages: 'external', external: ['*'], logLevel: 'silent' });
  for (const [file, input] of Object.entries(result.metafile.inputs)) {
    for (const dependency of input.imports) {
      const specifier = dependency.original || dependency.path;
      const alias = specifier.match(/^@cospace\/([^/]+)/)?.[1];
      const resolved = specifier.startsWith('.') ? path.resolve(root, path.dirname(file), specifier) : '';
      const target = alias || packageOf(resolved);
      const product = resolved && path.relative(root, resolved).replaceAll('\\', '/').match(/^(?:apps|adapters)\//);
      assert.ok(!product, `${file} imports product or adapter ${specifier}`);
      if (target && target !== name) assert.ok(dependencies.includes(target), `${file} imports forbidden package ${specifier}`);
    }
  }
}

console.log(`Verified ${integrationDeclarations.length} integration declaration(s) and host-neutral core, service API, transports, and UI boundaries.`);
