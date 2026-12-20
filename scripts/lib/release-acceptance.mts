/** Required, product-specific release evidence. Never replay raw host logs in CI. */
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  accessSync,
  appendFileSync,
  constants,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { cp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import vm from 'node:vm';
import { inspectTarball } from '../verify-tarball.mts';
import { compareVersions } from '../compare-semver.mts';
import { parseReleaseManifest, sha256File } from '../release-manifest.mts';

const root = path.resolve(import.meta.dirname, '../..');

const required = {
  dsh: [
    'the selected DSH source or installation is a host this package supports',
    'every package the plugin injects ships with the installed DSH',
    'the host seams the plugin binds to still exist',
    'every Client slot the plugin registers still exists',
    'every Client service the plugin injects is still provided',
    'the Client bundle registers through the Web module loader',
  ],
  extension: [
    'browser is up and the host registered',
    'MCP initialized',
    'read the document back through the bridge',
    'popup recent document opened the extension review page',
    'extension and Agent side panel synchronized edits in both directions',
    'URL-only side panel edited the document without a session and recovered on reload',
    'standalone and embedded review pages synchronized with MCP suggestions and decisions',
    'offline call reported EXTENSION_OFFLINE',
    'reconnected and issued a fresh preview link',
    'all assertions passed',
  ],
  companion: [
    'host_relays_mcp_requests_to_the_browser_and_back',
    'rust_companion_matches_the_reference_wire_contract',
    'registering_another_browser_preserves_existing_origins',
  ],
};
type Product = keyof typeof required;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const versionPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?$/u;
const shaPattern = /^[0-9a-f]{40}$/u;

/** Compare individual completion records with an independent list, including the runner outcome. */
export function assess(product: Product, output: string, exit: number | null, digest: string) {
  const lines = output.split(/\r?\n/u);
  const expected = required[product];
  const completed = lines.flatMap((line) => {
    if (product === 'extension') return line.startsWith('e2e: ') ? [line.slice(5)] : [];
    const name = (product === 'dsh' ? /^ok \d+ - (.+)$/u : /^test (.+) \.\.\. ok$/u).exec(
      line,
    )?.[1];
    return name ? [name] : [];
  });
  const missing = expected.filter(
    (name) => completed.filter((actual) => name === actual).length !== 1,
  );
  const skipped = lines.filter((line) => /# (SKIP|TODO)\b|\.\.\. ignored/u.test(line));
  const skipReasons = skipped.map((line) =>
    line.includes('no DSH source')
      ? 'missing_dsh'
      : line.includes('ships no')
        ? 'missing_host_sources'
        : line.includes('# TODO')
          ? 'todo'
          : 'skipped',
  );
  const summary =
    product === 'dsh'
      ? [
          'tests ' + expected.length,
          'pass ' + expected.length,
          'fail 0',
          'cancelled 0',
          'skipped 0',
          'todo 0',
        ].every((row) => lines.includes('# ' + row))
      : product === 'companion'
        ? !lines.some((line) => /\.\.\. ignored|[1-9]\d* ignored;/u.test(line))
        : true;
  const passed =
    exit === 0 &&
    /^[a-f0-9]{64}$/u.test(digest) &&
    expected.length > 0 &&
    !missing.length &&
    summary;
  return {
    product,
    artifactSha256: digest,
    expected: expected.length,
    completed: expected.length - missing.length,
    missing,
    skipReasons: skipReasons.slice(0, expected.length),
    summary,
    exit,
    passed,
  };
}

function fingerprint(file: string) {
  if (!statSync(file).isFile() || !statSync(file).size) throw new Error('invalid_artifact');
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

interface PreparedDshArtifact {
  readonly digest: string;
  readonly packageRoot: string;
  readonly temporaryDirectory: string;
  readonly manifest: Record<string, unknown>;
  readonly version: string;
  readonly commit: string | null;
}

interface HostSource {
  readonly directory: string;
  readonly version: string;
  readonly sha: string | null;
}

interface HostRuntime {
  readonly entry: string;
  readonly preloadTsx: boolean;
  readonly cwd: string;
  readonly version: string;
  readonly manifestPath: string | null;
  readonly kind?: 'npm-tarball' | 'directory' | 'source';
  readonly integrity?: string;
  readonly treeSha256?: string | null;
  readonly tarballSha256?: string | null;
}

const runtimeCheckNames = [
  'plugin_create',
  'plugin_edit',
  'plugin_read',
  'plugin_restart',
  'client_boot_graph',
  'client_inject_available',
  'client_bundle_served',
  'client_bundle_executed',
  'client_plugin_applied',
] as const;

function hostRevision(directory: string): string | null {
  const configured = process.env.COSPACE_DSH_SHA ?? process.env.COSPACE_DSH_REVISION;
  if (configured !== undefined && configured !== '') {
    if (!shaPattern.test(configured)) throw new Error('invalid_host_revision');
    return configured;
  }
  const result = spawnSync('git', ['-C', directory, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
    timeout: 5000,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  const revision = result.status === 0 ? result.stdout.trim() : '';
  return shaPattern.test(revision) ? revision : null;
}

function readHostSource(): HostSource {
  const configured = process.env.COSPACE_DSH_INSTALL;
  if (!configured || !path.isAbsolute(configured)) throw new Error('missing_dsh');
  const directory = path.resolve(configured);
  const manifestPath = path.join(directory, 'package.json');
  if (!statSync(manifestPath, { throwIfNoEntry: false })?.isFile()) throw new Error('missing_dsh');
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    throw new Error('invalid_dsh');
  }
  if (
    !isRecord(manifest) ||
    typeof manifest.name !== 'string' ||
    !manifest.name.startsWith('@deepseek-ai/dsh') ||
    typeof manifest.version !== 'string' ||
    !versionPattern.test(manifest.version)
  )
    throw new Error('invalid_dsh');
  return { directory, version: manifest.version, sha: hostRevision(directory) };
}

function expectedDshVersion(): string {
  const configured = process.env.COSPACE_RELEASE_VERSION;
  if (configured !== undefined && configured !== '') {
    if (!versionPattern.test(configured)) throw new Error('invalid_release_version');
    return configured;
  }
  try {
    const marker: unknown = JSON.parse(
      readFileSync(path.join(root, 'release/npm-version.json'), 'utf8'),
    );
    if (
      isRecord(marker) &&
      typeof marker.version === 'string' &&
      versionPattern.test(marker.version)
    )
      return marker.version;
  } catch {
    /* fall through to the stable failure code */
  }
  throw new Error('invalid_release_version');
}

function verifyReleaseBinding(artifact: string, digest: string, version: string): string | null {
  const configured = process.env.COSPACE_RELEASE_COMMIT;
  if (configured !== undefined && configured !== '' && !shaPattern.test(configured))
    throw new Error('invalid_release_commit');
  const candidatePath = path.join(path.dirname(artifact), 'release-candidate.json');
  if (!existsSync(candidatePath)) return configured && configured !== '' ? configured : null;
  let candidate: unknown;
  try {
    candidate = JSON.parse(readFileSync(candidatePath, 'utf8'));
  } catch {
    throw new Error('invalid_candidate_manifest');
  }
  if (!isRecord(candidate) || candidate.product !== 'dsh')
    throw new Error('candidate_product_mismatch');
  if (candidate.version !== version) throw new Error('artifact_version_mismatch');
  if (typeof candidate.commit !== 'string' || !shaPattern.test(candidate.commit))
    throw new Error('invalid_candidate_manifest');
  if (configured !== undefined && configured !== '' && candidate.commit !== configured)
    throw new Error('artifact_commit_mismatch');
  if (!Array.isArray(candidate.assets)) throw new Error('invalid_candidate_manifest');
  const name = path.basename(artifact);
  const asset = candidate.assets.find((entry) => isRecord(entry) && entry.name === name);
  if (
    !asset ||
    !isRecord(asset) ||
    asset.sha256 !== digest ||
    asset.bytes !== statSync(artifact).size
  )
    throw new Error('artifact_not_in_candidate');
  return candidate.commit;
}

function validateTarballEntries(entries: readonly { name: string; type: string }[]): void {
  if (entries.length === 0) throw new Error('invalid_artifact');
  for (const entry of entries) {
    if (entry.type !== '0' && entry.type !== '5') throw new Error('invalid_artifact');
    if (!entry.name.startsWith('package/') || entry.name.includes('\\'))
      throw new Error('invalid_artifact');
    if (entry.name === 'package/') continue;
    const segments = entry.name.slice('package/'.length).split('/');
    if (entry.name.endsWith('/')) segments.pop();
    if (segments.length === 0 || segments.some((segment) => ['', '.', '..'].includes(segment)))
      throw new Error('invalid_artifact');
  }
  for (const requiredEntry of [
    'package/package.json',
    'package/index.js',
    'package/client.js',
    'package/cordis.patch.yml',
    'package/adapter.json',
    'package/README.md',
    'package/LICENSE',
  ]) {
    if (!entries.some((entry) => entry.name === requiredEntry)) throw new Error('invalid_artifact');
  }
}

function prepareDshArtifact(artifact: string): PreparedDshArtifact {
  const absolute = path.resolve(artifact);
  let stat;
  try {
    stat = statSync(absolute);
  } catch {
    throw new Error('missing_artifact');
  }
  if (!stat.isFile() || stat.size === 0) throw new Error('invalid_artifact');
  const bytes = readFileSync(absolute);
  const digest = createHash('sha256').update(bytes).digest('hex');
  let entries: Array<{ name: string; type: string }>;
  try {
    entries = inspectTarball(bytes, 'artifact').entries;
  } catch {
    throw new Error('invalid_artifact');
  }
  validateTarballEntries(entries);
  const temporaryDirectory = mkdtempSync(path.join(tmpdir(), 'cospace-dsh-candidate-'));
  try {
    const extraction = spawnSync('tar', ['-xzf', absolute, '-C', temporaryDirectory], {
      encoding: 'utf8',
      timeout: 60000,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    if (extraction.error || extraction.status !== 0) throw new Error('invalid_artifact');
    const packageRoot = path.join(temporaryDirectory, 'package');
    if (!statSync(packageRoot, { throwIfNoEntry: false })?.isDirectory())
      throw new Error('invalid_artifact');
    let manifest: unknown;
    try {
      manifest = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
    } catch {
      throw new Error('invalid_artifact');
    }
    if (!isRecord(manifest)) throw new Error('invalid_artifact');
    if (manifest.name !== 'dsh-plugin-space') throw new Error('not_target_package');
    if (typeof manifest.version !== 'string' || !versionPattern.test(manifest.version))
      throw new Error('invalid_artifact');
    const expected = expectedDshVersion();
    if (manifest.version !== expected) throw new Error('artifact_version_mismatch');
    let adapter: unknown;
    try {
      adapter = JSON.parse(readFileSync(path.join(packageRoot, 'adapter.json'), 'utf8'));
    } catch {
      throw new Error('invalid_artifact');
    }
    if (!isRecord(adapter) || adapter.id !== 'dsh' || adapter.version !== manifest.version)
      throw new Error('invalid_artifact');
    for (const entry of ['index.js', 'client.js']) {
      const check = spawnSync(process.execPath, ['--check', path.join(packageRoot, entry)], {
        encoding: 'utf8',
        timeout: 30000,
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      if (check.error || check.status !== 0) throw new Error('invalid_package_entry');
    }
    const commit = verifyReleaseBinding(absolute, digest, manifest.version);
    return {
      digest,
      packageRoot,
      temporaryDirectory,
      manifest,
      version: manifest.version,
      commit,
    };
  } catch (error) {
    rmSync(temporaryDirectory, { recursive: true, force: true });
    throw error;
  }
}

function verifyExtractedPackage(packageRoot: string): void {
  const result = spawnSync(
    process.execPath,
    ['scripts/verify-dsh-package.mts', '--package-root', packageRoot],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 120000,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'ignore', 'ignore'],
    },
  );
  if (result.error || result.status !== 0) throw new Error('invalid_package_entry');
}

function dshFloor(manifest: Record<string, unknown>): string {
  const engines = manifest.engines;
  if (!isRecord(engines) || typeof engines.dsh !== 'string')
    throw new Error('invalid_plugin_engine');
  const match = /^>=(.+)$/u.exec(engines.dsh);
  if (!match?.[1] || !versionPattern.test(match[1])) throw new Error('invalid_plugin_engine');
  return match[1];
}

function runDshSourceChecks(packageRoot: string, host: HostSource) {
  return spawnSync(process.execPath, ['--test', '--test-reporter=tap', 'test/dsh-seams.test.ts'], {
    cwd: root,
    encoding: 'utf8',
    timeout: 900000,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
    env: {
      ...process.env,
      COSPACE_DSH_INSTALL: host.directory,
      COSPACE_DSH_PLUGIN_DIR: packageRoot,
    },
  });
}

function runtimeFromPackageManifest(manifestPath: string, directory: string): HostRuntime | null {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch {
    return null;
  }
  if (
    !isRecord(manifest) ||
    typeof manifest.name !== 'string' ||
    typeof manifest.version !== 'string' ||
    !versionPattern.test(manifest.version)
  )
    return null;
  if (manifest.name === '@deepseek-ai/dsh') {
    const bin = manifest.bin;
    const relative =
      typeof bin === 'string' ? bin : isRecord(bin) && typeof bin.dsh === 'string' ? bin.dsh : null;
    if (!relative) return null;
    const entry = path.resolve(directory, relative);
    if (!statSync(entry, { throwIfNoEntry: false })?.isFile()) return null;
    return { entry, preloadTsx: false, cwd: directory, version: manifest.version, manifestPath };
  }
  if (manifest.name === '@deepseek-ai/dsh-root') {
    const cliManifestPath = path.join(directory, 'apps/cli/package.json');
    if (existsSync(cliManifestPath)) {
      let cli: unknown;
      try {
        cli = JSON.parse(readFileSync(cliManifestPath, 'utf8'));
      } catch {
        cli = null;
      }
      if (
        isRecord(cli) &&
        cli.name === '@deepseek-ai/dsh' &&
        typeof cli.version === 'string' &&
        versionPattern.test(cli.version)
      ) {
        const bin = cli.bin;
        const relative =
          typeof bin === 'string'
            ? bin
            : isRecord(bin) && typeof bin.dsh === 'string'
              ? bin.dsh
              : null;
        if (relative) {
          const entry = path.resolve(directory, 'apps/cli', relative);
          if (statSync(entry, { throwIfNoEntry: false })?.isFile())
            return {
              entry,
              preloadTsx: false,
              cwd: directory,
              version: cli.version,
              manifestPath: cliManifestPath,
            };
        }
      }
    }
    const sourceEntry = path.join(directory, 'apps/cli/src/bin.ts');
    if (
      statSync(sourceEntry, { throwIfNoEntry: false })?.isFile() &&
      existsSync(path.join(directory, 'node_modules/tsx'))
    )
      return {
        entry: 'apps/cli/src/bin.ts',
        preloadTsx: true,
        cwd: directory,
        version: manifest.version,
        manifestPath,
      };
  }
  return null;
}

function inspectHostRuntime(candidate: string): HostRuntime | null {
  const resolved = path.resolve(candidate);
  const info = statSync(resolved, { throwIfNoEntry: false });
  if (!info) return null;
  if (info.isDirectory()) {
    const manifestPath = path.join(resolved, 'package.json');
    if (!statSync(manifestPath, { throwIfNoEntry: false })?.isFile()) return null;
    return runtimeFromPackageManifest(manifestPath, resolved);
  }
  if (!info.isFile()) return null;
  let directory = path.dirname(resolved);
  for (let depth = 0; depth < 6; depth += 1) {
    const manifestPath = path.join(directory, 'package.json');
    if (statSync(manifestPath, { throwIfNoEntry: false })?.isFile()) {
      const runtime = runtimeFromPackageManifest(manifestPath, directory);
      if (runtime?.version) {
        return {
          entry: resolved,
          preloadTsx: resolved.endsWith('.ts'),
          cwd: directory,
          version: runtime.version,
          manifestPath,
        };
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  return null;
}

function treeHashDirectory(directory: string): string {
  const rows: string[] = [];
  const walk = (current: string, relative: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name),
    )) {
      const nextRelative = relative ? `${relative}/${entry.name}` : entry.name;
      const absolute = path.join(current, entry.name);
      if (entry.isDirectory()) {
        rows.push(`d:${nextRelative}`);
        walk(absolute, nextRelative);
      } else if (entry.isFile()) {
        rows.push(
          `f:${nextRelative}:${createHash('sha256').update(readFileSync(absolute)).digest('hex')}`,
        );
      } else if (entry.isSymbolicLink()) {
        rows.push(`l:${nextRelative}:${readlinkSync(absolute)}`);
      }
    }
  };
  walk(directory, '');
  return createHash('sha256').update(rows.join('\n')).digest('hex');
}

function validateRuntimeTarballEntries(entries: readonly { name: string; type: string }[]): void {
  if (entries.length === 0) throw new Error('invalid_host_runtime');
  for (const entry of entries) {
    if (entry.type !== '0' && entry.type !== '5') throw new Error('invalid_host_runtime');
    if (!entry.name.startsWith('package/') || entry.name.includes('\\'))
      throw new Error('invalid_host_runtime');
    if (entry.name === 'package/') continue;
    const segments = entry.name.slice('package/'.length).split('/');
    if (entry.name.endsWith('/')) segments.pop();
    if (segments.length === 0 || segments.some((segment) => ['', '.', '..'].includes(segment)))
      throw new Error('invalid_host_runtime');
  }
  if (!entries.some((entry) => entry.name === 'package/package.json'))
    throw new Error('invalid_host_runtime');
}

function verifyRuntimeIdentity(runtime: HostRuntime, source: HostSource): HostRuntime {
  let manifest: Record<string, unknown> | null = null;
  if (runtime.manifestPath) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(runtime.manifestPath, 'utf8'));
      if (isRecord(parsed)) manifest = parsed;
    } catch {
      throw new Error('invalid_host_runtime');
    }
  }
  const expectedTarball = process.env.COSPACE_DSH_RUNTIME_TARBALL?.trim();
  const expectedIntegrity = process.env.COSPACE_DSH_RUNTIME_INTEGRITY?.trim();
  if (expectedIntegrity && !expectedTarball) throw new Error('missing_runtime_tarball');
  if (expectedTarball) {
    if (!manifest || manifest.name !== '@deepseek-ai/dsh') throw new Error('invalid_host_runtime');
    const tarballPath = path.resolve(expectedTarball);
    let bytes: Buffer;
    try {
      bytes = readFileSync(tarballPath);
    } catch {
      throw new Error('missing_runtime_tarball');
    }
    let entries: Array<{ name: string; type: string }>;
    try {
      entries = inspectTarball(bytes, 'runtime').entries;
    } catch {
      throw new Error('invalid_host_runtime');
    }
    validateRuntimeTarballEntries(entries);
    const integrity = 'sha512-' + createHash('sha512').update(bytes).digest('base64');
    if (expectedIntegrity && expectedIntegrity !== integrity)
      throw new Error('runtime_integrity_mismatch');
    const temporaryDirectory = mkdtempSync(path.join(tmpdir(), 'cospace-dsh-runtime-'));
    try {
      const extraction = spawnSync('tar', ['-xzf', tarballPath, '-C', temporaryDirectory], {
        encoding: 'utf8',
        timeout: 60000,
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      if (extraction.error || extraction.status !== 0) throw new Error('invalid_host_runtime');
      const packageRoot = path.join(temporaryDirectory, 'package');
      let tarballManifest: unknown;
      try {
        tarballManifest = JSON.parse(readFileSync(path.join(packageRoot, 'package.json'), 'utf8'));
      } catch {
        throw new Error('invalid_host_runtime');
      }
      if (
        !isRecord(tarballManifest) ||
        tarballManifest.name !== '@deepseek-ai/dsh' ||
        tarballManifest.version !== runtime.version
      )
        throw new Error('host_version_mismatch');
      const tarballTree = treeHashDirectory(packageRoot);
      const runtimeTree = treeHashDirectory(runtime.cwd);
      if (tarballTree !== runtimeTree) throw new Error('runtime_tree_mismatch');
      return {
        ...runtime,
        kind: 'npm-tarball',
        integrity,
        treeSha256: runtimeTree,
        tarballSha256: createHash('sha256').update(bytes).digest('hex'),
      };
    } finally {
      rmSync(temporaryDirectory, { recursive: true, force: true });
    }
  }
  if (manifest?.name === '@deepseek-ai/dsh') {
    const tree = treeHashDirectory(runtime.cwd);
    return {
      ...runtime,
      kind: 'directory',
      integrity: 'sha256-' + tree,
      treeSha256: tree,
      tarballSha256: null,
    };
  }
  if (!source.sha) throw new Error('missing_host_revision');
  return {
    ...runtime,
    kind: 'source',
    integrity: 'source-sha256:' + source.sha,
    treeSha256: null,
    tarballSha256: null,
  };
}

function resolveHostRuntime(source: HostSource): HostRuntime | null {
  const requiredRuntime =
    process.env.COSPACE_DSH_RUNTIME_REQUIRED === '1' ||
    process.env.COSPACE_DSH_RUNTIME_REQUIRED === 'true';
  const configured = process.env.COSPACE_DSH_RUNTIME?.trim();
  let runtime: HostRuntime | null = null;
  if (configured) {
    runtime = inspectHostRuntime(configured);
    if (!runtime) throw new Error('invalid_host_runtime');
  } else {
    runtime = inspectHostRuntime(source.directory);
    if (!runtime) {
      if (requiredRuntime) throw new Error('missing_host_runtime');
      return null;
    }
  }
  if (runtime.version !== source.version) throw new Error('host_version_mismatch');
  return verifyRuntimeIdentity(runtime, source);
}

function packageRootOfFromRequire(requireFrom: NodeRequire, name: string): string | null {
  try {
    return path.dirname(requireFrom.resolve(`${name}/package.json`));
  } catch {
    try {
      let directory = path.dirname(requireFrom.resolve(name));
      for (;;) {
        try {
          const manifest: unknown = JSON.parse(
            readFileSync(path.join(directory, 'package.json'), 'utf8'),
          );
          if (isRecord(manifest) && manifest.name === name) return directory;
        } catch {
          /* keep walking */
        }
        const parent = path.dirname(directory);
        if (parent === directory) return null;
        directory = parent;
      }
    } catch {
      return null;
    }
  }
}

async function copyDependency(
  name: string,
  destinationModules: string,
  resolvers: readonly NodeRequire[],
  seen: Set<string>,
): Promise<void> {
  if (seen.has(name)) return;
  seen.add(name);
  const source = resolvers
    .map((resolver) => packageRootOfFromRequire(resolver, name))
    .find((value): value is string => typeof value === 'string');
  if (!source) throw new Error('missing_host_dependency');
  const manifest: unknown = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'));
  if (!isRecord(manifest)) throw new Error('missing_host_dependency');
  const destination = path.join(destinationModules, name);
  await mkdir(path.dirname(destination), { recursive: true });
  await cp(source, destination, { recursive: true });
  for (const dependency of Object.keys(
    isRecord(manifest.dependencies) ? manifest.dependencies : {},
  )) {
    if (dependency.startsWith('node:')) continue;
    await copyDependency(dependency, destinationModules, resolvers, seen);
  }
}

function hostEnvironment(isolationRoot: string) {
  const home = path.join(isolationRoot, 'home');
  return {
    PATH: process.env.PATH ?? '',
    HOME: home,
    DSH_HOME: path.join(home, '.dsh'),
    COSPACE_WEB_HOME: path.join(isolationRoot, 'data'),
    TMPDIR: path.join(isolationRoot, 'tmp'),
  };
}

function clientProxy(documentProxy?: unknown) {
  const proxy: unknown = new Proxy(function () {}, {
    get(_target, property) {
      if (property === 'then') return undefined;
      if (property === Symbol.toPrimitive) return () => '';
      if (property === 'toString') return () => '';
      if (property === 'nodeType') return 1;
      if (property === 'ownerDocument') return documentProxy;
      if (property === 'length') return 0;
      if (property === '__esModule' || property === 'default') return proxy;
      return proxy;
    },
    apply() {
      return proxy;
    },
    construct() {
      return proxy as object;
    },
    set() {
      return true;
    },
  });
  return proxy;
}

function materializeClientBundle(servedScript: string) {
  let registration: unknown;
  const documentProxy = clientProxy();
  const noop = () => {};
  const sandbox: Record<string, unknown> = {
    window: {
      __ModuleLoader__: {
        load(value: unknown) {
          registration = value;
        },
      },
    },
    document: documentProxy,
    navigator: { userAgent: 'node' },
    location: { href: 'http://127.0.0.1/' },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop },
    addEventListener: noop,
    removeEventListener: noop,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    requestAnimationFrame: noop,
    console,
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    AbortController,
    AbortSignal,
    Response,
    Request,
    Headers,
    fetch,
    HTMLElement: function () {},
    Element: function () {},
    Node: function () {},
    CSSStyleSheet: function () {},
  };
  try {
    vm.runInNewContext(servedScript, sandbox, { timeout: 10000 });
  } catch {
    throw new Error('client_bundle_execution_failed');
  }
  if (
    !isRecord(registration) ||
    registration.id !== 'dsh-plugin-space' ||
    typeof registration.factory !== 'function'
  )
    throw new Error('client_bundle_unregistered');
  const reactProxy = clientProxy(documentProxy);
  let exports: unknown;
  try {
    exports = registration.factory((specifier: unknown) => {
      if (specifier === 'react' || specifier === 'react/jsx-runtime' || specifier === 'react-dom')
        return reactProxy;
      throw new Error('client_bundle_external_missing');
    });
  } catch (error) {
    if (error instanceof Error && /^[a-z_]+$/u.test(error.message)) throw error;
    throw new Error('client_bundle_execution_failed');
  }
  return { exports, documentProxy };
}

/** Verify the served candidate bundle executes, materializes, and applies under the loader contract. */
export function validateDshClientLoad(input: {
  readonly clientSource: string;
  readonly manifest: Record<string, unknown>;
  readonly graph: unknown;
  readonly servedScript: string;
}): string[] {
  if (!isRecord(input.graph) || !Array.isArray(input.graph.entries))
    throw new Error('client_boot_graph_invalid');
  const entries = input.graph.entries.filter(isRecord);
  const row = entries.find((entry) => entry.id === 'dsh-plugin-space');
  if (!row) throw new Error('client_not_in_boot_graph');
  const declared =
    isRecord(input.manifest.dsh) &&
    isRecord(input.manifest.dsh.client) &&
    Array.isArray(input.manifest.dsh.client.inject)
      ? input.manifest.dsh.client.inject
      : null;
  if (!declared || declared.some((id) => typeof id !== 'string' || !id))
    throw new Error('client_inject_mismatch');
  const rowInject = Array.isArray(row.inject)
    ? row.inject.filter((id): id is string => typeof id === 'string')
    : [];
  if (
    rowInject.length !== declared.length ||
    !declared.every((id) => rowInject.includes(id as string))
  )
    throw new Error('client_inject_mismatch');
  if (typeof row.url !== 'string' || !row.url) throw new Error('client_bundle_missing');
  if (
    (declared as string[]).some(
      (id) =>
        !entries.some((entry) => entry.id === id && typeof entry.url === 'string' && entry.url),
    )
  )
    throw new Error('client_inject_missing');
  const normalizedServed = input.servedScript.replace(
    /\n?;?\s*\/\/# sourceMappingURL=[^\n]*\s*$/u,
    '',
  );
  if (normalizedServed.trimEnd() !== input.clientSource.trimEnd())
    throw new Error('client_bundle_mismatch');
  const { exports, documentProxy } = materializeClientBundle(input.servedScript);
  if (
    !isRecord(exports) ||
    typeof exports.name !== 'string' ||
    typeof exports.apply !== 'function' ||
    !Array.isArray(exports.inject) ||
    exports.inject.some((name) => typeof name !== 'string' || !name)
  )
    throw new Error('client_plugin_invalid');
  const serviceProxy = clientProxy(documentProxy);
  const localeNamespaces: string[] = [];
  const slotNames: string[] = [];
  const context: Record<string, unknown> = {
    get: () => serviceProxy,
    effect: (callback: () => unknown) => {
      callback();
      return () => {};
    },
    inject: (names: unknown, callback: (scope: Record<string, unknown>) => unknown) => {
      if (!Array.isArray(names)) return;
      const scope: Record<string, unknown> = { ...context };
      for (const name of names) scope[String(name)] = serviceProxy;
      callback(scope);
    },
    slots: {
      inject: (name: string, callback: () => unknown) => {
        callback();
        slotNames.push(name);
        return () => {};
      },
      register: (definition: unknown) => {
        if (isRecord(definition) && typeof definition.name === 'string')
          slotNames.push(definition.name);
        return () => {};
      },
    },
    locale: {
      register: (namespace: string) => {
        localeNamespaces.push(namespace);
        return () => {};
      },
      bind: () => (key: string) => key,
      getSnapshot: () => ({ active: 'en' }),
    },
    uiSession: serviceProxy,
    uiConversation: serviceProxy,
    sidebarRight: serviceProxy,
    sidebarRightTabs: serviceProxy,
    sessions: serviceProxy,
    uiWorkspace: serviceProxy,
    workspaces: serviceProxy,
    layout: serviceProxy,
    conversation: serviceProxy,
  };
  try {
    (exports.apply as (ctx: unknown) => void)(context);
  } catch {
    throw new Error('client_apply_failed');
  }
  if (
    !localeNamespaces.includes('space') ||
    !slotNames.includes('main') ||
    !slotNames.includes('sidebar.right.pane.tab')
  )
    throw new Error('client_apply_failed');
  return [
    'client_boot_graph',
    'client_inject_available',
    'client_bundle_served',
    'client_bundle_executed',
    'client_plugin_applied',
  ];
}

interface HostProbeOptions {
  readonly isolationRoot: string;
  readonly packageRoot: string;
  readonly artifact: string;
  readonly packageVersion: string;
  readonly runtime: HostRuntime;
}

/** Boot one real DSH host against an isolated profile containing the candidate tarball. */
export async function isolatedHostAcceptance(options: HostProbeOptions) {
  const checks: string[] = [];
  try {
    const home = path.join(options.isolationRoot, 'home');
    for (const directory of [
      home,
      path.join(home, '.dsh'),
      path.join(options.isolationRoot, 'data'),
      path.join(options.isolationRoot, 'tmp'),
    ])
      await mkdir(directory, { recursive: true, mode: 0o700 });
    const env = hostEnvironment(options.isolationRoot);
    const cliArguments = (command: readonly string[]) => [
      '--import',
      'data:text/javascript,' +
        encodeURIComponent(
          'const parent=process.ppid;setInterval(()=>{if(process.ppid!==parent||process.ppid===1)process.exit(1)},500).unref()',
        ),
      ...(options.runtime.preloadTsx ? ['--import', 'tsx/esm'] : []),
      options.runtime.entry,
      ...command,
    ];
    const init = spawnSync(process.execPath, cliArguments(['web', '--help']), {
      cwd: options.runtime.cwd,
      env,
      encoding: 'utf8',
      timeout: 90000,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    if (init.error || init.status !== 0) throw new Error('host_init_failed');
    const profileDirectory = path.join(home, '.dsh', 'profiles', 'web');
    const profileManifestPath = path.join(profileDirectory, 'package.json');
    if (!statSync(profileManifestPath, { throwIfNoEntry: false })?.isFile())
      throw new Error('host_profile_missing');
    let profileManifest: unknown;
    try {
      profileManifest = JSON.parse(readFileSync(profileManifestPath, 'utf8'));
    } catch {
      throw new Error('host_profile_invalid');
    }
    if (
      !isRecord(profileManifest) ||
      !isRecord(profileManifest.dsh) ||
      !isRecord(profileManifest.dsh.profile) ||
      !Array.isArray(profileManifest.dsh.profile.bundles) ||
      !isRecord(profileManifest.dependencies)
    )
      throw new Error('host_profile_invalid');
    const nodeModules = path.join(profileDirectory, 'node_modules');
    const pluginDestination = path.join(nodeModules, 'dsh-plugin-space');
    await mkdir(nodeModules, { recursive: true });
    await cp(options.packageRoot, pluginDestination, { recursive: true, dereference: true });
    const realPlugin = await realpath(pluginDestination);
    const realIsolation = await realpath(options.isolationRoot);
    if (
      realPlugin !==
      path.join(
        realIsolation,
        'home',
        '.dsh',
        'profiles',
        'web',
        'node_modules',
        'dsh-plugin-space',
      )
    )
      throw new Error('plugin_outside_isolation');
    const installedManifest: unknown = JSON.parse(
      await readFile(path.join(pluginDestination, 'package.json'), 'utf8'),
    );
    if (
      !isRecord(installedManifest) ||
      installedManifest.name !== 'dsh-plugin-space' ||
      installedManifest.version !== options.packageVersion
    )
      throw new Error('artifact_version_mismatch');
    const pluginManifest: Record<string, unknown> = installedManifest;
    const candidateClientSource = await readFile(path.join(pluginDestination, 'client.js'), 'utf8');
    const resolvers: NodeRequire[] = [];
    const dependencyRoot = process.env.COSPACE_DSH_DEPENDENCY_ROOT?.trim();
    if (dependencyRoot)
      resolvers.push(createRequire(path.join(path.resolve(dependencyRoot), 'package.json')));
    resolvers.push(createRequire(path.join(root, 'adapters/dsh/package.json')));
    if (options.runtime.manifestPath) resolvers.push(createRequire(options.runtime.manifestPath));
    const seen = new Set<string>();
    for (const dependency of Object.keys(
      isRecord(installedManifest.dependencies) ? installedManifest.dependencies : {},
    )) {
      if (dependency.startsWith('node:')) continue;
      await copyDependency(dependency, nodeModules, resolvers, seen);
    }
    const bundles = profileManifest.dsh.profile.bundles;
    if (!bundles.every((bundle) => typeof bundle === 'string'))
      throw new Error('host_profile_invalid');
    profileManifest.dependencies = {
      ...profileManifest.dependencies,
      'dsh-plugin-space': `file:${options.artifact}`,
    };
    profileManifest.dsh.profile.bundles = [...new Set([...bundles, 'dsh-plugin-space'])];
    await writeFile(profileManifestPath, `${JSON.stringify(profileManifest, null, 2)}\n`);
    const runHost = async (
      verify: (
        call: (method: string, args: Record<string, unknown>) => Promise<Record<string, unknown>>,
        session: { origin: string; cookie: string; pageUrl: URL },
      ) => Promise<void>,
    ) => {
      const child = spawn(
        process.execPath,
        cliArguments(['web', '--no-open', '--host', '127.0.0.1', '--port', '0']),
        {
          cwd: options.runtime.cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      const closed = once(child, 'close');
      let output = '';
      const append = (chunk: Buffer) => {
        output = (output + chunk.toString()).slice(-32768);
      };
      child.stdout.on('data', append);
      child.stderr.on('data', append);
      const timeout = AbortSignal.timeout(60000);
      try {
        const entry = await new Promise<URL>((resolve, reject) => {
          const fail = () => reject(new Error('host_boot_failed'));
          timeout.addEventListener('abort', fail, { once: true });
          void closed.then(fail, fail);
          const inspect = () => {
            if (/skipping profile bundle ["']?dsh-plugin-space/u.test(output))
              return reject(new Error('plugin_skipped'));
            const match = /(?:^|\n)dsh web: (http:\/\/127\.0\.0\.1:\d+\/\S+)\r?\n/u.exec(output);
            if (match?.[1]) resolve(new URL(match[1]));
          };
          child.stdout.on('data', inspect);
          child.stderr.on('data', inspect);
        });
        if (/skipping profile bundle ["']?dsh-plugin-space/u.test(output))
          throw new Error('plugin_skipped');
        const login = await fetch(entry, {
          redirect: 'manual',
          signal: AbortSignal.timeout(10000),
        });
        const cookie = login.headers
          .getSetCookie()
          .map((value) => value.split(';')[0])
          .join('; ');
        if (!cookie || ![302, 303, 307].includes(login.status)) throw new Error('host_auth_failed');
        const pageUrl = new URL(login.headers.get('location') ?? './', entry);
        const call = async (method: string, args: Record<string, unknown>) => {
          const response = await fetch(entry.origin + '/cospace-api', {
            method: 'POST',
            headers: { cookie, origin: entry.origin, 'content-type': 'application/json' },
            body: JSON.stringify({ method, args }),
            redirect: 'error',
            signal: AbortSignal.timeout(10000),
          });
          const data: unknown = await response.json();
          if (!response.ok || !isRecord(data) || !isRecord(data.result))
            throw new Error('plugin_request_failed');
          return data.result;
        };
        await verify(call, { origin: entry.origin, cookie, pageUrl });
        if (/skipping profile bundle ["']?dsh-plugin-space/u.test(output))
          throw new Error('plugin_skipped');
      } finally {
        child.kill('SIGTERM');
        if (!(await Promise.race([closed, delay(5000, null, { ref: false })]))) {
          child.kill('SIGKILL');
          await closed;
        }
      }
    };
    const content = `# CoSpace release acceptance ${randomUUID()}\n\nBody ${randomUUID()}\n`;
    let documentId = '';
    let version = 0;
    await runHost(async (call, session) => {
      const page = await fetch(session.pageUrl, {
        headers: { cookie: session.cookie },
        redirect: 'follow',
        signal: AbortSignal.timeout(10000),
      });
      if (!page.ok) throw new Error('client_page_failed');
      const html = await page.text();
      const match =
        /globalThis\["__DSH_BOOT__"\]\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/u.exec(html) ??
        /window\.__DSH_BOOT__\s*=\s*(\{[\s\S]*?\})\s*;?\s*<\/script>/u.exec(html);
      if (!match?.[1]) throw new Error('client_boot_graph_missing');
      let graph: unknown;
      try {
        graph = JSON.parse(match[1]);
      } catch {
        throw new Error('client_boot_graph_invalid');
      }
      const row =
        isRecord(graph) && Array.isArray(graph.entries)
          ? graph.entries.filter(isRecord).find((entry) => entry.id === 'dsh-plugin-space')
          : undefined;
      if (!row || typeof row.url !== 'string' || !row.url)
        throw new Error('client_not_in_boot_graph');
      const scriptUrl = new URL(row.url, session.pageUrl);
      const served = await fetch(scriptUrl, {
        headers: { cookie: session.cookie },
        signal: AbortSignal.timeout(10000),
      });
      if (!served.ok) throw new Error('client_bundle_served_failed');
      const servedScript = await served.text();
      checks.push(
        ...validateDshClientLoad({
          clientSource: candidateClientSource,
          manifest: pluginManifest,
          graph,
          servedScript,
        }),
      );
      const created = await call('createDocument', {
        content: '# Release candidate',
        operationId: randomUUID(),
        baseTreeRevision: 0,
      });
      if (typeof created.id !== 'string' || !Number.isSafeInteger(created.version))
        throw new Error('plugin_create_failed');
      documentId = created.id;
      version = Number(created.version);
      checks.push('plugin_create');
      const updated = await call('updateDocument', {
        docId: documentId,
        baseVersion: version,
        operationId: randomUUID(),
        content,
      });
      if (updated.content !== content) throw new Error('plugin_edit_failed');
      checks.push('plugin_edit');
      const read = await call('readDocument', { docId: documentId });
      if (read.content !== content) throw new Error('plugin_read_failed');
      checks.push('plugin_read');
    });
    await runHost(async (call) => {
      const read = await call('readDocument', { docId: documentId });
      if (read.content !== content) throw new Error('plugin_restart_failed');
      checks.push('plugin_restart');
    });
    return { ok: true, checks };
  } catch (error) {
    return {
      ok: false,
      reason:
        error instanceof Error && /^[a-z_]+$/u.test(error.message)
          ? error.message
          : 'host_runtime_failed',
      checks,
    };
  }
}

function runIsolatedHostProbe(
  packageRoot: string,
  artifact: string,
  packageVersion: string,
  runtime: HostRuntime,
): { ok: boolean; reason?: string; checks: string[] } {
  const isolationRoot = mkdtempSync(path.join(tmpdir(), 'cospace-dsh-host-'));
  try {
    const options = {
      isolationRoot,
      packageRoot,
      artifact: path.resolve(artifact),
      packageVersion,
      runtime,
    };
    const script =
      'const mod = await import(process.env.COSPACE_ACCEPTANCE_MODULE);' +
      'const result = await mod.isolatedHostAcceptance(JSON.parse(process.env.COSPACE_ACCEPTANCE_OPTIONS));' +
      'process.stdout.write(JSON.stringify(result));';
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: root,
      encoding: 'utf8',
      timeout: 180000,
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024 * 1024,
      env: {
        ...process.env,
        COSPACE_ACCEPTANCE_MODULE: import.meta.url,
        COSPACE_ACCEPTANCE_OPTIONS: JSON.stringify(options),
      },
    });
    const text = (result.stdout ?? '').trim();
    if (result.error || result.status !== 0 || !text) {
      return { ok: false, reason: 'host_runtime_failed', checks: [] };
    }
    try {
      const parsed: unknown = JSON.parse(text);
      if (
        isRecord(parsed) &&
        typeof parsed.ok === 'boolean' &&
        Array.isArray(parsed.checks) &&
        parsed.checks.every((check) => typeof check === 'string')
      )
        return {
          ok: parsed.ok,
          ...(parsed.ok
            ? {}
            : {
                reason:
                  typeof parsed.reason === 'string' && /^[a-z_]+$/u.test(parsed.reason)
                    ? parsed.reason
                    : 'host_runtime_failed',
              }),
          checks: parsed.checks as string[],
        };
    } catch {
      /* handled below */
    }
    return { ok: false, reason: 'host_runtime_failed', checks: [] };
  } finally {
    rmSync(isolationRoot, { recursive: true, force: true });
  }
}

function run(product: Product) {
  const opts = {
    encoding: 'utf8',
    timeout: 900000,
    killSignal: 'SIGKILL',
    maxBuffer: 16 * 1024 * 1024,
  } as const;
  if (product === 'companion')
    return spawnSync(
      'cargo',
      ['test', '--locked', '--manifest-path', 'apps/cospace-companion/Cargo.toml'],
      opts,
    );
  if (product === 'extension') {
    const chrome = process.env.COSPACE_E2E_CHROME ?? '';
    if (!path.isAbsolute(chrome) || !statSync(chrome, { throwIfNoEntry: false })?.isFile())
      throw new Error('missing_chromium');
    accessSync(chrome, constants.X_OK);
    const extension = process.env.COSPACE_E2E_EXTENSION;
    if (!extension || !statSync(path.join(extension, 'manifest.json')).isFile())
      throw new Error('missing_extension');
    return spawnSync(process.execPath, ['scripts/e2e-companion.mts'], opts);
  }
  throw new Error('unsupported_product');
}

/** Run only the selected product gate and emit a bounded summary tied to the staged bytes. */
export function releaseAcceptance(product: string, artifact: string) {
  if (product !== 'dsh' && product !== 'extension' && product !== 'companion')
    throw new Error('unknown_product');
  const selected = product as Product;
  let digest = '';
  let reason = 'incomplete_evidence';
  let output = '',
    exit: number | null = null;
  let prepared: PreparedDshArtifact | undefined;
  let sourceHost: HostSource | undefined;
  let runtime: HostRuntime | null = null;
  let runtimeChecks: string[] = [];
  let runtimeState = 'not_run';
  let report: ReturnType<typeof assess> & Record<string, unknown>;
  try {
    if (selected === 'dsh') {
      sourceHost = readHostSource();
      prepared = prepareDshArtifact(artifact);
      digest = prepared.digest;
      verifyExtractedPackage(prepared.packageRoot);
      const floor = dshFloor(prepared.manifest);
      if (compareVersions(sourceHost.version, floor) < 0) throw new Error('unsupported_host');
      const result = runDshSourceChecks(prepared.packageRoot, sourceHost);
      output = result.stdout ?? '';
      exit = result.error ? null : result.status;
      const sourceReport = assess(selected, output, exit, digest);
      if (sourceReport.passed) {
        runtime = resolveHostRuntime(sourceHost);
        if (runtime !== null) {
          if (!sourceHost.sha) throw new Error('missing_host_revision');
          const probe = runIsolatedHostProbe(
            prepared.packageRoot,
            artifact,
            prepared.version,
            runtime,
          );
          if (!probe.ok) {
            runtimeState = 'failed';
            throw new Error(probe.reason ?? 'host_runtime_failed');
          }
          runtimeState = 'passed';
          runtimeChecks = probe.checks;
        }
      } else if (exit === null) reason = 'interrupted_or_timeout';
      else if (exit !== 0) reason = 'runner_failed';
      const passed =
        sourceReport.passed &&
        runtimeState !== 'failed' &&
        (process.env.COSPACE_DSH_RUNTIME_REQUIRED === '1' ||
        process.env.COSPACE_DSH_RUNTIME_REQUIRED === 'true'
          ? runtimeState === 'passed'
          : true);
      report = {
        ...sourceReport,
        sourceHostVersion: sourceHost.version,
        sourceHostSha: sourceHost.sha,
        runtimeHostVersion: runtime?.version ?? null,
        runtimeHostIntegrity: runtime?.integrity ?? null,
        runtimeHostTreeSha256: runtime?.treeSha256 ?? null,
        runtimeHostTarballSha256: runtime?.tarballSha256 ?? null,
        runtimeHostKind: runtime?.kind ?? null,
        packageVersion: prepared.version,
        commit: prepared.commit,
        runtime: runtimeState,
        runtimeChecks,
        passed,
      };
      if (passed) reason = 'complete';
      else if (reason === 'incomplete_evidence' && runtimeState === 'not_run')
        reason = 'incomplete_evidence';
    } else {
      digest = fingerprint(artifact);
      const result = run(selected);
      if (fingerprint(artifact) !== digest) throw new Error('artifact_changed');
      output = result.stdout ?? '';
      exit = result.error ? null : result.status;
      if (exit === null) reason = 'interrupted_or_timeout';
      else if (exit !== 0) reason = 'runner_failed';
      report = assess(selected, output, exit, digest);
      if (report.passed) reason = 'complete';
    }
  } catch (error) {
    reason =
      error instanceof Error && /^[a-z_]+$/u.test(error.message) ? error.message : 'missing_input';
    const base = assess(selected, output, exit, digest);
    report = {
      ...base,
      ...(sourceHost
        ? { sourceHostVersion: sourceHost.version, sourceHostSha: sourceHost.sha }
        : {}),
      ...(prepared ? { packageVersion: prepared.version, commit: prepared.commit } : {}),
      ...(selected === 'dsh'
        ? {
            runtimeHostVersion: runtime?.version ?? null,
            runtimeHostIntegrity: runtime?.integrity ?? null,
            runtimeHostTreeSha256: runtime?.treeSha256 ?? null,
            runtimeHostTarballSha256: runtime?.tarballSha256 ?? null,
            runtimeHostKind: runtime?.kind ?? null,
            runtime: runtimeState,
            runtimeChecks,
          }
        : {}),
      passed: false,
    };
  } finally {
    if (prepared) rmSync(prepared.temporaryDirectory, { recursive: true, force: true });
  }
  const json = JSON.stringify({ ...report, reason: report.passed ? 'complete' : reason });
  console.log(json);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, '\n    ' + json + '\n');
  if (report.passed && process.env.GITHUB_OUTPUT) {
    const lines = ['artifact=' + digest];
    if (sourceHost) {
      lines.push('source_host_version=' + sourceHost.version);
      if (sourceHost.sha) lines.push('source_host_sha=' + sourceHost.sha);
    }
    if (prepared) {
      lines.push('package_version=' + prepared.version);
      if (prepared.commit) lines.push('commit=' + prepared.commit);
    }
    if (runtime) {
      lines.push('runtime_host_version=' + runtime.version);
      if (runtime.integrity) lines.push('runtime_host_integrity=' + runtime.integrity);
      if (runtime.treeSha256) lines.push('runtime_host_tree_sha256=' + runtime.treeSha256);
      if (runtime.tarballSha256) lines.push('runtime_host_tarball_sha256=' + runtime.tarballSha256);
    }
    appendFileSync(process.env.GITHUB_OUTPUT, lines.join('\n') + '\n');
  }
  return report.passed ? 0 : 1;
}

interface EvidenceExpectation {
  readonly version: string;
  readonly tag: string;
  readonly commit: string;
  readonly artifact: string;
  readonly manifestPath: string;
}

function evidenceExpectationFromEnv(env: NodeJS.ProcessEnv): EvidenceExpectation {
  const version = env.COSPACE_RELEASE_VERSION?.trim();
  const tag = env.COSPACE_RELEASE_TAG?.trim();
  const commit = env.COSPACE_RELEASE_COMMIT?.trim();
  const artifact = env.NPM_TARBALL?.trim();
  const manifestPath = env.COSPACE_RELEASE_MANIFEST?.trim();
  if (
    !version ||
    !versionPattern.test(version) ||
    !tag ||
    !commit ||
    !shaPattern.test(commit) ||
    !artifact ||
    !manifestPath
  )
    throw new Error('missing_evidence_input');
  const parsedTag = /^dsh-v(.+)$/u.exec(tag);
  if (!parsedTag?.[1] || parsedTag[1] !== version) throw new Error('evidence_tag_mismatch');
  return {
    version,
    tag,
    commit,
    artifact: path.resolve(artifact),
    manifestPath: path.resolve(manifestPath),
  };
}

function candidateBinding(
  artifact: string,
  manifestPath: string,
  expected: Pick<EvidenceExpectation, 'version' | 'tag' | 'commit'>,
) {
  let stat;
  try {
    stat = statSync(artifact);
  } catch {
    throw new Error('missing_artifact');
  }
  if (!stat.isFile() || stat.size === 0) throw new Error('invalid_artifact');
  const bytes = stat.size;
  const sha256 = sha256File(artifact);
  let manifest;
  try {
    manifest = parseReleaseManifest(JSON.parse(readFileSync(manifestPath, 'utf8')));
  } catch {
    throw new Error('invalid_candidate_manifest');
  }
  if (
    manifest.product !== 'dsh' ||
    manifest.version !== expected.version ||
    manifest.tag !== expected.tag ||
    manifest.commit !== expected.commit
  )
    throw new Error('candidate_mismatch');
  const asset = manifest.assets.find((entry) => entry.name === path.basename(artifact));
  if (!asset || asset.sha256 !== sha256 || asset.bytes !== bytes)
    throw new Error('artifact_not_in_candidate');
  return { name: path.basename(artifact), bytes, sha256, manifestSha256: sha256File(manifestPath) };
}

function evidenceHost(report: unknown, role: 'minimum' | 'current', expectedSha256: string) {
  if (!isRecord(report)) throw new Error('evidence_mismatch');
  if (
    report.product !== 'dsh' ||
    report.passed !== true ||
    report.artifactSha256 !== expectedSha256 ||
    report.runtime !== 'passed' ||
    !Array.isArray(report.runtimeChecks) ||
    !runtimeCheckNames.every((name) => (report.runtimeChecks as unknown[]).includes(name))
  )
    throw new Error('evidence_mismatch');
  if (
    typeof report.sourceHostVersion !== 'string' ||
    !versionPattern.test(report.sourceHostVersion) ||
    typeof report.sourceHostSha !== 'string' ||
    !shaPattern.test(report.sourceHostSha) ||
    typeof report.runtimeHostVersion !== 'string' ||
    !versionPattern.test(report.runtimeHostVersion) ||
    report.runtimeHostVersion !== report.sourceHostVersion ||
    typeof report.runtimeHostIntegrity !== 'string' ||
    !report.runtimeHostIntegrity
  )
    throw new Error('evidence_mismatch');
  return {
    role,
    source: { version: report.sourceHostVersion, sha: report.sourceHostSha },
    runtime: {
      version: report.runtimeHostVersion,
      kind: typeof report.runtimeHostKind === 'string' ? report.runtimeHostKind : null,
      integrity: report.runtimeHostIntegrity,
      treeSha256:
        typeof report.runtimeHostTreeSha256 === 'string' ? report.runtimeHostTreeSha256 : null,
      tarballSha256:
        typeof report.runtimeHostTarballSha256 === 'string'
          ? report.runtimeHostTarballSha256
          : null,
    },
    checks: report.runtimeChecks,
    artifactSha256: report.artifactSha256,
  };
}

/** Build the cross-job evidence bound to one candidate tarball from both host reports. */
export function writeDshEvidence(env: NodeJS.ProcessEnv = process.env) {
  const expected = evidenceExpectationFromEnv(env);
  const floorPath = env.COSPACE_DSH_FLOOR_REPORT?.trim();
  const currentPath = env.COSPACE_DSH_CURRENT_REPORT?.trim();
  const output = env.COSPACE_DSH_EVIDENCE_OUTPUT?.trim();
  if (!floorPath || !currentPath || !output) throw new Error('missing_evidence_input');
  const candidate = candidateBinding(expected.artifact, expected.manifestPath, expected);
  let floor: unknown;
  let current: unknown;
  try {
    floor = JSON.parse(readFileSync(floorPath, 'utf8'));
    current = JSON.parse(readFileSync(currentPath, 'utf8'));
  } catch {
    throw new Error('invalid_host_report');
  }
  for (const report of [floor, current]) {
    if (
      !isRecord(report) ||
      report.packageVersion !== expected.version ||
      report.commit !== expected.commit ||
      report.artifactSha256 !== candidate.sha256
    )
      throw new Error('evidence_binding_mismatch');
  }
  const evidence = {
    schema: 1,
    product: 'dsh',
    version: expected.version,
    tag: expected.tag,
    commit: expected.commit,
    candidate,
    hosts: [
      evidenceHost(floor, 'minimum', candidate.sha256),
      evidenceHost(current, 'current', candidate.sha256),
    ],
  };
  writeFileSync(output, `${JSON.stringify(evidence, null, 2)}\n`, { mode: 0o600 });
  return evidence;
}

/** Verify a downloaded evidence artifact against freshly downloaded candidate bytes. */
export function verifyDshEvidence(env: NodeJS.ProcessEnv = process.env) {
  const expected = evidenceExpectationFromEnv(env);
  const evidencePath = env.COSPACE_DSH_EVIDENCE?.trim();
  if (!evidencePath) throw new Error('missing_evidence_input');
  let evidence: unknown;
  try {
    evidence = JSON.parse(readFileSync(evidencePath, 'utf8'));
  } catch {
    throw new Error('invalid_evidence');
  }
  const candidate = candidateBinding(expected.artifact, expected.manifestPath, expected);
  if (
    !isRecord(evidence) ||
    evidence.schema !== 1 ||
    evidence.product !== 'dsh' ||
    evidence.version !== expected.version ||
    evidence.tag !== expected.tag ||
    evidence.commit !== expected.commit ||
    !isRecord(evidence.candidate) ||
    evidence.candidate.name !== candidate.name ||
    evidence.candidate.bytes !== candidate.bytes ||
    evidence.candidate.sha256 !== candidate.sha256 ||
    evidence.candidate.manifestSha256 !== candidate.manifestSha256 ||
    !Array.isArray(evidence.hosts) ||
    evidence.hosts.length !== 2
  )
    throw new Error('evidence_mismatch');
  const hosts = evidence.hosts.map((host) => {
    if (!isRecord(host)) throw new Error('evidence_mismatch');
    const role = host.role;
    if (role !== 'minimum' && role !== 'current') throw new Error('evidence_mismatch');
    if (!isRecord(host.source) || !isRecord(host.runtime)) throw new Error('evidence_mismatch');
    if (
      typeof host.source.version !== 'string' ||
      !versionPattern.test(host.source.version) ||
      typeof host.source.sha !== 'string' ||
      !shaPattern.test(host.source.sha) ||
      typeof host.runtime.version !== 'string' ||
      !versionPattern.test(host.runtime.version) ||
      host.runtime.version !== host.source.version ||
      typeof host.runtime.integrity !== 'string' ||
      !host.runtime.integrity ||
      !Array.isArray(host.checks) ||
      !runtimeCheckNames.every((name) => (host.checks as unknown[]).includes(name)) ||
      host.artifactSha256 !== candidate.sha256
    )
      throw new Error('evidence_mismatch');
    return {
      role,
      source: { version: host.source.version, sha: host.source.sha },
      runtime: {
        version: host.runtime.version,
        kind: typeof host.runtime.kind === 'string' ? host.runtime.kind : null,
        integrity: host.runtime.integrity,
        treeSha256: typeof host.runtime.treeSha256 === 'string' ? host.runtime.treeSha256 : null,
        tarballSha256:
          typeof host.runtime.tarballSha256 === 'string' ? host.runtime.tarballSha256 : null,
      },
      checks: host.checks,
      artifactSha256: host.artifactSha256,
    };
  });
  if (
    hosts.find((host) => host.role === 'minimum') === undefined ||
    hosts.find((host) => host.role === 'current') === undefined
  )
    throw new Error('evidence_mismatch');
  if (env.GITHUB_STEP_SUMMARY) {
    const summary = {
      product: 'dsh',
      version: expected.version,
      commit: expected.commit,
      candidate,
      hosts,
    };
    appendFileSync(
      env.GITHUB_STEP_SUMMARY,
      `\n- DSH release evidence verified: ${JSON.stringify(summary)}\n`,
    );
  }
  return {
    schema: 1,
    product: 'dsh',
    version: expected.version,
    tag: expected.tag,
    commit: expected.commit,
    candidate,
    hosts,
  };
}
