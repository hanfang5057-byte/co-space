import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { access, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import brand from '../packages/brand/metadata.json' with { type: 'json' };
import { TOOL_NAMES } from '../packages/agent-contract/src/index.ts';
import { clientCssProblems } from './lib/client-css.mts';
import { inspectTarball } from './verify-tarball.mts';
import type { DshContext } from '../adapters/dsh/index.ts';

const root = path.resolve(import.meta.dirname, '..');
const argv = process.argv.slice(2);
let packageRootArgument: string | undefined;
for (let index = 0; index < argv.length; index += 1) {
  const argument = argv[index];
  if (argument === '--package-root') {
    const value = argv[index + 1];
    if (!value || packageRootArgument !== undefined)
      throw new Error('--package-root requires one directory');
    packageRootArgument = value;
    index += 1;
    continue;
  }
  throw new Error(`unknown argument ${JSON.stringify(argument)}`);
}
const packageRoot = packageRootArgument
  ? path.resolve(packageRootArgument)
  : path.join(root, 'adapters/dsh/dist');
const manifest = JSON.parse(await readFile(path.join(packageRoot, 'package.json'), 'utf8'));
assert.equal(manifest.name, 'dsh-plugin-space');
assert.equal(manifest.description, brand.description.en);
assert.equal(manifest.private, undefined, 'the staged npm package must be publishable');
assert.equal(manifest.dsh?.bundle?.patch, './cordis.patch.yml');
for (const file of [
  'index.js',
  'client.js',
  'cordis.patch.yml',
  'icon.svg',
  'README.md',
  'adapter.json',
  'docs/DETAIL.md',
  'docs/DETAIL.zh.md',
  'assets/preview.png',
  'LICENSE',
  'locale/en.json',
  'locale/zh.json',
]) {
  await access(path.join(packageRoot, file));
}
// The client appends this stylesheet inside a plugin-scoped `<style>`, so an
// empty or wrong one ships a panel with no styles and no error anywhere else.
const clientBundlePath = path.join(packageRoot, 'client.js');
const clientCssFindings = clientCssProblems(await readFile(clientBundlePath, 'utf8'));
assert.ok(
  clientCssFindings.length === 0,
  `${path.relative(root, clientBundlePath)}: ${clientCssFindings.join('; ')}`,
);
for (const entryFile of ['index.js', 'client.js']) {
  const check = spawnSync(process.execPath, ['--check', path.join(packageRoot, entryFile)], {
    encoding: 'utf8',
    timeout: 30000,
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  assert.equal(check.status, 0, `${entryFile} must be valid JavaScript`);
}
// The published plugin must be able to upgrade a profile an earlier release
// wrote. Losing that code silently is how a data-layout change turns into a
// workspace that only offers "retry", so assert it on the artifact itself.
const indexBundle = await readFile(path.join(packageRoot, 'index.js'), 'utf8');
assert.ok(
  indexBundle.includes('pre-kernel-'),
  'the packaged plugin must ship the conversion for the previous data layout',
);
assert.ok(
  !indexBundle.includes('new SpaceService'),
  'the packaged plugin must not carry the retired review services',
);
const packageAdapter = JSON.parse(await readFile(path.join(packageRoot, 'adapter.json'), 'utf8'));
assert.equal(packageAdapter.id, 'dsh');
assert.equal(
  packageAdapter.version,
  manifest.version,
  'the packaged adapter version must match the npm manifest',
);
const packageReadme = await readFile(path.join(packageRoot, 'README.md'), 'utf8');
assert.ok(
  packageReadme.includes(`dsh plugin add dsh-plugin-space@${manifest.version}`),
  'the packaged README must advertise the packaged version',
);
for (const [locale, language] of [
  ['zh', 'zh'],
  ['en', 'en'],
] as const) {
  const data = JSON.parse(
    await readFile(path.join(packageRoot, 'locale', `${locale}.json`), 'utf8'),
  );
  assert.equal(data.meta.title, brand.name[language]);
  assert.equal(
    data.meta.description,
    brand.description[language],
    'the detail page must show the brand description',
  );
}

const market = JSON.parse(await readFile(path.join(root, 'market/index.json'), 'utf8'));
const marketPlugin = market.plugins?.find(
  (plugin: { name: string; title: unknown; description: unknown; icon: string }) =>
    plugin.name === manifest.name,
);
assert.ok(marketPlugin, 'the market index must list the DSH plugin');
assert.deepEqual(
  marketPlugin.title,
  brand.name,
  'the market title must come from the brand metadata',
);
assert.deepEqual(
  marketPlugin.description,
  brand.description,
  'the market description must come from the brand metadata',
);
const [marketIcon, brandIcon] = await Promise.all([
  readFile(path.join(root, 'market', marketPlugin.icon)),
  readFile(path.join(root, brand.icon)),
]);
assert.deepEqual(marketIcon, brandIcon, 'the market icon must match the brand icon');

const entry = await readFile(path.join(packageRoot, 'index.js'), 'utf8');
assert.doesNotMatch(
  entry,
  /(?:from\s*|import\s*)["'](?:\.\.?\/|(?:packages|adapters)\/)/,
  'the release entry must not depend on monorepo source paths',
);
assert.doesNotMatch(
  entry,
  /(?:from\s*|import\s*)["']@cospace\//,
  'the release entry must not depend on private workspace packages',
);
// Every top-level external must be a Node builtin or a declared dependency, so
// a real `dsh plugin add` install can resolve it from the package directory.
const entryImports = [...entry.matchAll(/^import\s+(?:[\w$,\s{}]*?\s+from\s+)?["']([^"']+)["']/gm)]
  .map((match) => match[1])
  .filter((name): name is string => name !== undefined);
const unresolvable = entryImports.filter(
  (name) => !name.startsWith('node:') && !Object.hasOwn(manifest.dependencies ?? {}, name),
);
assert.deepEqual(
  unresolvable,
  [],
  'the release entry must import only Node builtins and declared dependencies',
);
const releaseVersion =
  process.env.COSPACE_RELEASE_VERSION ||
  JSON.parse(await readFile(path.join(root, 'release/npm-version.json'), 'utf8')).version;
assert.equal(manifest.version, releaseVersion, 'the release marker must match the staged package');
assert.doesNotMatch(
  entry,
  /local-runtime|local-server|endpoint\.json|secrets\.json|cospace-session/i,
  'the DSH package must not ship a daemon client or runtime management surface',
);
assert.equal(
  manifest.files.includes('runtime/**'),
  false,
  'the plugin package must not include a Local Server runtime directory',
);

const home = await mkdtemp(path.join(tmpdir(), 'space-pack-check-'));
const isolatedPackage = await mkdtemp(path.join(tmpdir(), 'space-package-load-'));
await writeFile(path.join(isolatedPackage, 'package.json'), '{"type":"module"}\n');
await cp(path.join(packageRoot, 'index.js'), path.join(isolatedPackage, 'index.js'));
// Mirror the dependency layout a real `dsh plugin add` install gets, so the
// load below cannot be masked by workspace node_modules. Dependencies are
// copied with their declared dependency closure.
const dependencyRoot = process.env.COSPACE_DSH_DEPENDENCY_ROOT?.trim();
const requireFromAdapter = createRequire(
  dependencyRoot
    ? path.join(path.resolve(dependencyRoot), 'package.json')
    : path.join(root, 'adapters/dsh/package.json'),
);

/** Package root of one dependency; packages that do not export their manifest are located by walking up from the resolved entry. */
const packageRootOf = (name: string): string => {
  try {
    return path.dirname(requireFromAdapter.resolve(`${name}/package.json`));
  } catch {
    let directory = path.dirname(requireFromAdapter.resolve(name));
    for (;;) {
      try {
        if (JSON.parse(readFileSync(path.join(directory, 'package.json'), 'utf8')).name === name)
          return directory;
      } catch {
        /* keep walking */
      }
      const parent = path.dirname(directory);
      if (parent === directory) throw new Error(`cannot locate the package root of ${name}`);
      directory = parent;
    }
  }
};

const copyDependency = async (name: string): Promise<void> => {
  const source = packageRootOf(name);
  const manifest = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'));
  const destination = path.join(isolatedPackage, 'node_modules', name);
  await mkdir(path.dirname(destination), { recursive: true });
  await cp(source, destination, { recursive: true });
  for (const dependency of Object.keys(manifest.dependencies ?? {})) {
    if (dependency.startsWith('node:')) continue;
    await copyDependency(dependency);
  }
};
await copyDependency('zod');
await copyDependency('@deepseek-ai/schemastery');
const registrations: Array<{ route: { path?: string } }> = [];
const disposers: Array<() => void> = [];
const registeredTools: string[] = [];
const ctx = {} as DshContext & {
  webServer: { register(route: { path?: string; [key: string]: unknown }): () => void };
  systemPrompt: { section: () => () => void; getSectionOrder: () => number };
};
Object.assign(ctx, {
  get: (_name: string) => undefined,
  inject: (_dependencies: string[], callback: (scope: unknown) => void) => callback(ctx),
  effect: (callback: () => void | (() => void)) => {
    const dispose = callback();
    if (typeof dispose === 'function') disposers.push(dispose);
  },
  tools: {
    register: (definition: unknown) => {
      if (
        definition &&
        typeof definition === 'object' &&
        'name' in definition &&
        typeof definition.name === 'string'
      )
        registeredTools.push(definition.name);
      return () => {};
    },
  },
  webServer: {
    register: (route: { path?: string; [key: string]: unknown }) => {
      registrations.push({ route });
      return () => {};
    },
  },
  systemPrompt: { section: () => () => {}, getSectionOrder: () => 0 },
});

try {
  const plugin = await import(pathToFileURL(path.join(isolatedPackage, 'index.js')).href);
  assert.equal(plugin.name, 'dsh-space');
  assert.ok(plugin.Config, 'the plugin declares its Config schema');
  assert.deepEqual(plugin.inject, ['tools']);
  plugin.apply(ctx, { home });
  // Compare with the shared contract instead of a copy: the registry drifts the
  // moment a tool is added or folded into another one.
  assert.deepEqual([...registeredTools].sort(), [...TOOL_NAMES].sort());
  const registration = registrations[0];
  assert.ok(registration);
  assert.equal(registration.route.path, '/cospace-api');
} finally {
  for (const dispose of disposers.reverse()) dispose?.();
  await Promise.all([
    rm(home, { recursive: true, force: true }),
    rm(isolatedPackage, { recursive: true, force: true }),
  ]);
}

// When a packed tarball has already been staged (pack:dsh, or the publish
// workflow), prove it is a readable archive before it can be uploaded.
const stagedTarball = path.join(
  root,
  'artifacts/npm-packages',
  `${manifest.name}-${manifest.version}.tgz`,
);
if (!packageRootArgument && existsSync(stagedTarball)) {
  const { entries } = inspectTarball(await readFile(stagedTarball), path.basename(stagedTarball));
  assert.ok(entries.length > 0, 'the staged tarball must contain at least one entry');
}

console.log(
  `Verified ${manifest.name}@${manifest.version}: in-process DSH lifecycle, bundled source boundaries, native tool and authenticated route registration, and tarball structure.`,
);
