/** Required, product-specific release evidence. Never replay raw host logs in CI. */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import type { Readable, Writable } from 'node:stream';
import {
  accessSync,
  appendFileSync,
  constants,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { cp, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { inspectTarball } from '../verify-tarball.mts';
import { compareVersions } from '../compare-semver.mts';
import { parseReleaseManifest, sha256File } from '../release-manifest.mts';

const root = path.resolve(import.meta.dirname, '../..');

const companionChecks = [
  'candidate_reports_version',
  'candidate_initializes_mcp',
  'candidate_doctor_matches',
  'candidate_native_install',
  'candidate_bridge_readback',
  'candidate_native_cleanup',
] as const;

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
  companion: companionChecks,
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

/** Require a complete successful CI run for one exact main commit. */
export function ciReleaseGate(
  runs: unknown,
  expected: { readonly commit: string; readonly branch?: string },
): {
  ready: boolean;
  pending: boolean;
  reason: 'complete' | 'ci_missing' | 'ci_pending' | 'ci_failed';
  run?: { id: number; url: string | null };
} {
  if (!shaPattern.test(expected.commit)) throw new Error('invalid_ci_expected');
  if (!Array.isArray(runs)) throw new Error('invalid_ci_evidence');
  const parsed = runs.map((run) => {
    if (
      !isRecord(run) ||
      !Number.isSafeInteger(run.databaseId) ||
      Number(run.databaseId) <= 0 ||
      typeof run.headSha !== 'string' ||
      !shaPattern.test(run.headSha) ||
      typeof run.status !== 'string' ||
      (run.conclusion !== null && typeof run.conclusion !== 'string') ||
      (run.headBranch !== undefined &&
        run.headBranch !== null &&
        typeof run.headBranch !== 'string') ||
      (run.url !== undefined && typeof run.url !== 'string')
    )
      throw new Error('invalid_ci_evidence');
    return {
      id: Number(run.databaseId),
      headSha: run.headSha,
      headBranch: typeof run.headBranch === 'string' ? run.headBranch : null,
      status: run.status,
      conclusion: run.conclusion,
      url: typeof run.url === 'string' ? run.url : null,
    };
  });
  const matching = parsed.filter(
    (run) =>
      run.headSha === expected.commit &&
      (expected.branch === undefined || run.headBranch === expected.branch),
  );
  if (!matching.length) return { ready: false, pending: false, reason: 'ci_missing' };
  if (matching.some((run) => run.status !== 'completed'))
    return { ready: false, pending: true, reason: 'ci_pending' };
  if (matching.some((run) => run.conclusion !== 'success'))
    return { ready: false, pending: false, reason: 'ci_failed' };
  const selected = [...matching].sort((left, right) => right.id - left.id)[0]!;
  return {
    ready: true,
    pending: false,
    reason: 'complete',
    run: { id: selected.id, url: selected.url },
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

interface DshHostSpec {
  readonly version: string;
  readonly ref: string;
  readonly sourceSha: string;
  readonly runtimeIntegrity: string;
}

interface DshHostPolicy {
  readonly repository: string;
  readonly minimum: DshHostSpec;
  readonly current: DshHostSpec;
}

function parseDshHostSpec(value: unknown, role: string): DshHostSpec {
  if (
    !isRecord(value) ||
    typeof value.version !== 'string' ||
    !versionPattern.test(value.version) ||
    typeof value.ref !== 'string' ||
    !value.ref ||
    /\s/u.test(value.ref) ||
    typeof value.sourceSha !== 'string' ||
    !shaPattern.test(value.sourceSha) ||
    typeof value.runtimeIntegrity !== 'string' ||
    !/^sha512-[A-Za-z0-9+/]{86}==$/u.test(value.runtimeIntegrity)
  )
    throw new Error(`invalid_host_policy:${role}`);
  return {
    version: value.version,
    ref: value.ref,
    sourceSha: value.sourceSha,
    runtimeIntegrity: value.runtimeIntegrity,
  };
}

/** Trusted, checked-in host policy used by both the verify and publish jobs. */
export function loadDshHostPolicy(): DshHostPolicy {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path.join(root, 'release/dsh-hosts.json'), 'utf8'));
  } catch {
    throw new Error('invalid_host_policy');
  }
  if (
    !isRecord(raw) ||
    raw.schema !== 1 ||
    typeof raw.repository !== 'string' ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(raw.repository)
  )
    throw new Error('invalid_host_policy');
  return {
    repository: raw.repository,
    minimum: parseDshHostSpec(raw.minimum, 'minimum'),
    current: parseDshHostSpec(raw.current, 'current'),
  };
}

function verifyHostPolicy(
  role: string | undefined,
  sourceHost: HostSource,
  runtime: HostRuntime,
): void {
  if (role === undefined || role === '') return;
  if (role !== 'minimum' && role !== 'current') throw new Error('invalid_host_role');
  const expected = loadDshHostPolicy()[role];
  if (
    sourceHost.version !== expected.version ||
    sourceHost.sha !== expected.sourceSha ||
    runtime.version !== expected.version ||
    runtime.kind !== 'npm-tarball' ||
    runtime.integrity !== expected.runtimeIntegrity
  )
    throw new Error('host_policy_mismatch');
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

/** Verify the graph row, declared injections, and exact served candidate bytes. */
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
  return ['client_boot_graph', 'client_inject_available', 'client_bundle_served'];
}

const dshClientRequiredSlots = [
  'main',
  'sidebar.panellist',
  'conversation.user.text.node',
  'sidebar.right.pane.tab',
  'sidebar.right.pane.tab.title',
  'sidebar.right.tab.menu.item',
  'shell.overlay',
  'tool.call.toolview',
] as const;

interface DshClientBoundaryState {
  readonly requiredInject: readonly string[];
  readonly loadedModules: readonly string[];
  readonly moduleErrors: readonly string[];
  readonly requiredServices: readonly string[];
  readonly availableServices: readonly string[];
  readonly candidateActive: boolean;
  readonly requiredSlots: readonly string[];
  readonly candidateSlots: readonly string[];
  readonly localeNamespace: string;
  readonly localeKey: string;
  readonly localeValue: string;
}

/** Require the real client loader and Cordis services to have delivered the candidate. */
export function validateDshClientBoundaryState(state: DshClientBoundaryState): string[] {
  const loaded = new Set(state.loadedModules);
  const failed = new Set(state.moduleErrors);
  if (
    !state.requiredInject.length ||
    state.requiredInject.some((id) => !loaded.has(id) || failed.has(id)) ||
    failed.size > 0
  )
    throw new Error('client_inject_load_failed');
  const available = new Set(state.availableServices);
  if (
    !state.requiredServices.length ||
    state.requiredServices.some((name) => !available.has(name)) ||
    !state.candidateActive
  )
    throw new Error('client_plugin_not_active');
  const slots = new Set(state.candidateSlots);
  if (state.requiredSlots.some((key) => !slots.has(key)))
    throw new Error('client_slots_unavailable');
  if (
    state.localeNamespace !== 'space' ||
    !state.localeKey ||
    !state.localeValue ||
    state.localeValue === state.localeKey
  )
    throw new Error('client_locale_unavailable');
  return ['client_bundle_executed', 'client_plugin_applied'];
}

function makeBrowserElement(): Record<string, unknown> {
  const noop = () => {};
  const style = {
    setProperty: noop,
    removeProperty: noop,
    getPropertyValue: () => '',
    getPropertyPriority: () => '',
  };
  return {
    dataset: {},
    style,
    className: '',
    textContent: '',
    innerHTML: '',
    children: [],
    append: noop,
    appendChild: noop,
    prepend: noop,
    remove: noop,
    replaceChildren: noop,
    replaceWith: noop,
    addEventListener: noop,
    removeEventListener: noop,
    setAttribute: noop,
    removeAttribute: noop,
    getAttribute: () => null,
    toggleAttribute: noop,
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({
      x: 0,
      y: 0,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
      width: 0,
      height: 0,
    }),
    focus: noop,
    blur: noop,
    click: noop,
    insertAdjacentHTML: noop,
    attributes: [],
    childNodes: [],
    namespaceURI: 'http://www.w3.org/2000/svg',
    localName: 'svg',
  };
}

function installBrowserGlobals(pageUrl: URL): () => void {
  const noop = () => {};
  const documentStub: Record<string, unknown> = {
    documentElement: makeBrowserElement(),
    body: makeBrowserElement(),
    head: makeBrowserElement(),
    createElement: makeBrowserElement,
    createElementNS: makeBrowserElement,
    createTextNode: () => ({}),
    importNode: (node: unknown) => node,
    addEventListener: noop,
    removeEventListener: noop,
    querySelector: () => null,
    querySelectorAll: () => [],
    getElementById: () => makeBrowserElement(),
    readyState: 'complete',
    visibilityState: 'visible',
    fonts: new EventTarget(),
    hasFocus: () => true,
    prepend: noop,
    append: noop,
    remove: noop,
    replaceChildren: noop,
    defaultView: globalThis,
    adoptedStyleSheets: [],
  };
  const values: Record<string, unknown> = {
    window: globalThis,
    self: globalThis,
    document: documentStub,
    navigator: { userAgent: 'node', language: 'en', languages: ['en'], platform: 'linux' },
    location: {
      href: pageUrl.href,
      origin: pageUrl.origin,
      host: pageUrl.host,
      hostname: pageUrl.hostname,
      protocol: pageUrl.protocol,
      pathname: pageUrl.pathname,
      search: pageUrl.search,
      hash: '',
    },
    localStorage: { getItem: () => null, setItem: noop, removeItem: noop, clear: noop },
    sessionStorage: { getItem: () => null, setItem: noop, removeItem: noop, clear: noop },
    addEventListener: noop,
    removeEventListener: noop,
    dispatchEvent: () => true,
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    matchMedia: () => ({
      matches: false,
      addEventListener: noop,
      removeEventListener: noop,
      addListener: noop,
      removeListener: noop,
    }),
    ResizeObserver: class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
    MutationObserver: class {
      observe(): void {}
      disconnect(): void {}
    },
    HTMLElement: class {},
    Element: class {},
    Node: class {},
    CSSStyleSheet: class {},
    getComputedStyle: () => ({ getPropertyValue: () => '', getPropertyPriority: () => '' }),
    innerWidth: 1280,
    innerHeight: 800,
    scrollX: 0,
    scrollY: 0,
    devicePixelRatio: 1,
    DOMParser: class {
      parseFromString(): { documentElement: Record<string, unknown> } {
        return { documentElement: makeBrowserElement() };
      }
    },
  };
  const previous: Array<[string, PropertyDescriptor | undefined]> = [];
  for (const [name, value] of Object.entries(values)) {
    previous.push([name, Object.getOwnPropertyDescriptor(globalThis, name)]);
    try {
      Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
    } catch {
      /* Keep the host global when the runtime makes it read-only. */
    }
  }
  return () => {
    for (const [name, descriptor] of previous.reverse()) {
      try {
        if (descriptor === undefined) Reflect.deleteProperty(globalThis, name);
        else Object.defineProperty(globalThis, name, descriptor);
      } catch {
        /* A cleanup failure must not replace the boundary result. */
      }
    }
  };
}

interface ShellStaticModule {
  readonly id: string;
  readonly factory: (require: (specifier: string) => unknown) => unknown;
}

async function captureShellStaticModules(runtime: HostRuntime): Promise<ShellStaticModule[]> {
  const requireBase = runtime.manifestPath ?? path.join(runtime.cwd, 'package.json');
  const runtimeRequire = createRequire(requireBase);
  const frontendRoot = packageRootOfFromRequire(runtimeRequire, '@deepseek-ai/dsh-web-frontend');
  if (!frontendRoot) throw new Error('client_static_modules_failed');
  const html = readFileSync(path.join(frontendRoot, 'dist/index.html'), 'utf8');
  const asset =
    /<script\b[^>]*type="module"[^>]*src="\.\/([^"]+\.js)"/u.exec(html)?.[1] ??
    /<script\b[^>]*src="\.\/([^"]+\.js)"[^>]*type="module"/u.exec(html)?.[1];
  if (!asset) throw new Error('client_static_modules_failed');
  const assetPath = path.resolve(frontendRoot, 'dist', asset);
  if (!assetPath.startsWith(path.resolve(frontendRoot, 'dist') + path.sep))
    throw new Error('client_static_modules_failed');
  let resolveCapture: (modules: ShellStaticModule[]) => void = () => {};
  const captured = new Promise<ShellStaticModule[]>((resolve) => {
    resolveCapture = resolve;
  });
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  const previous = Object.getOwnPropertyDescriptor(globalThis, '__ModuleLoader__');
  globalRecord.__ModuleLoader__ = {
    create(options: { staticModules?: unknown }) {
      if (Array.isArray(options.staticModules)) {
        resolveCapture(
          options.staticModules.filter(
            (entry): entry is ShellStaticModule =>
              isRecord(entry) &&
              typeof entry.id === 'string' &&
              typeof entry.factory === 'function',
          ),
        );
      }
      throw new Error('cospace_static_capture');
    },
  };
  try {
    await import(pathToFileURL(assetPath).href);
    const modules = await Promise.race([
      captured,
      delay(10000, null, { ref: false }).then(() => {
        throw new Error('client_static_modules_failed');
      }),
    ]);
    if (!modules.length) throw new Error('client_static_modules_failed');
    return modules;
  } catch {
    throw new Error('client_static_modules_failed');
  } finally {
    try {
      if (previous === undefined) Reflect.deleteProperty(globalThis, '__ModuleLoader__');
      else Object.defineProperty(globalThis, '__ModuleLoader__', previous);
    } catch {
      /* best effort */
    }
  }
}

/** Boot the real DSH loader and Cordis service tree against a live host session. */
async function validateDshClientRuntime(input: {
  readonly graph: unknown;
  readonly manifest: Record<string, unknown>;
  readonly candidateSource: string;
  readonly servedScript: string;
  readonly pageUrl: URL;
  readonly cookie: string;
  readonly runtime: HostRuntime;
}): Promise<string[]> {
  const declared =
    isRecord(input.manifest.dsh) &&
    isRecord(input.manifest.dsh.client) &&
    Array.isArray(input.manifest.dsh.client.inject)
      ? input.manifest.dsh.client.inject.filter(
          (id): id is string => typeof id === 'string' && id.length > 0,
        )
      : [];
  if (!declared.length) throw new Error('client_inject_mismatch');
  if (!isRecord(input.graph) || !Array.isArray(input.graph.entries))
    throw new Error('client_boot_graph_invalid');
  const graphEntries = input.graph.entries.filter(isRecord);
  const rowsById = new Map<string, Record<string, unknown>>();
  for (const row of graphEntries) {
    if (typeof row.id === 'string') rowsById.set(row.id, row);
  }
  const selected = new Set<string>();
  const add = (rawId: string): void => {
    const id = rawId.endsWith('/client') ? rawId.slice(0, -'/client'.length) : rawId;
    if (selected.has(id) || !rowsById.has(id)) return;
    selected.add(id);
    const row = rowsById.get(id)!;
    for (const list of [row.inject, row.external]) {
      if (!Array.isArray(list)) continue;
      for (const dependency of list) if (typeof dependency === 'string') add(dependency);
    }
  };
  for (const row of graphEntries) {
    if (row.immediately === true && typeof row.id === 'string') add(row.id);
  }
  add('dsh-plugin-space');
  for (const id of declared) add(id);
  // The tool view slot this package contributes to is declared by ui-tool under the chat.slot.
  add('@deepseek-ai/dsh-client-ui-chat');
  add('@deepseek-ai/dsh-client-ui-tool');
  const selectedRows = [...selected]
    .map((id) => rowsById.get(id))
    .filter((row): row is Record<string, unknown> => row !== undefined);
  const filteredGraph = {
    rev: input.graph.rev,
    ...(input.graph.release === undefined ? {} : { release: input.graph.release }),
    entries: selectedRows,
    batches: selectedRows.map((row) => ({
      phase: 'application',
      url: row.url,
      rev: row.rev,
      entries: [row.id],
    })),
  };
  const consoleMethods = ['log', 'info', 'warn', 'error', 'debug'] as const;
  const originalConsole = consoleMethods.map(
    (name) => [name, console[name]] as [typeof name, (typeof console)[typeof name]],
  );
  const restoreBrowser = installBrowserGlobals(input.pageUrl);
  const globalRecord = globalThis as unknown as Record<string, unknown>;
  try {
    for (const name of consoleMethods)
      (console as unknown as Record<string, unknown>)[name] = () => {};
    const staticModules = await captureShellStaticModules(input.runtime);
    const cordisModule = await (staticModules
      .find((module) => module.id === '@deepseek-ai/cordis')!
      .factory(() => {
        throw new Error('client_runtime_unavailable');
      }) as Record<string, unknown>);
    const ContextConstructor = cordisModule.Context;
    if (typeof ContextConstructor !== 'function') throw new Error('client_runtime_unavailable');
    const runtimeRequire = createRequire(
      input.runtime.manifestPath ?? path.join(input.runtime.cwd, 'package.json'),
    );
    const loaderRoot = packageRootOfFromRequire(
      runtimeRequire,
      '@deepseek-ai/cordis-plugin-loader',
    );
    if (!loaderRoot) throw new Error('client_runtime_unavailable');
    const loaderManifest: unknown = JSON.parse(
      readFileSync(path.join(loaderRoot, 'package.json'), 'utf8'),
    );
    if (!isRecord(loaderManifest)) throw new Error('client_runtime_unavailable');
    const loaderEntry = path.resolve(
      loaderRoot,
      typeof loaderManifest.main === 'string' ? loaderManifest.main : 'index.js',
    );
    const loaderModule = (await import(pathToFileURL(loaderEntry).href)) as Record<string, unknown>;
    const LoaderConstructor = loaderModule.default ?? loaderModule.Loader;
    if (typeof LoaderConstructor !== 'function') throw new Error('client_runtime_unavailable');

    const pendingQueue: Array<Record<string, unknown>> = [];
    const target: Record<string, unknown> = {
      mode: 'queue',
      pendingQueue,
      load(registration: unknown) {
        if (isRecord(registration)) pendingQueue.push(registration);
      },
      create(options: Record<string, unknown>) {
        if (this.mode !== 'queue') throw new Error('client_bootstrap_failed');
        const index = pendingQueue.findIndex(
          (registration) => registration.id === '@deepseek-ai/dsh-client-modules',
        );
        const registration = pendingQueue[index];
        if (!registration || typeof registration.factory !== 'function')
          throw new Error('client_bootstrap_failed');
        pendingQueue.splice(index, 1);
        const bootstrapExports = (registration.factory as (require: unknown) => unknown)(() => {
          throw new Error('client_bootstrap_failed');
        });
        if (
          !isRecord(bootstrapExports) ||
          typeof bootstrapExports.createClientModuleSystem !== 'function' ||
          typeof bootstrapExports.apply !== 'function'
        )
          throw new Error('client_bootstrap_failed');
        return (
          bootstrapExports.createClientModuleSystem as (
            target: unknown,
            bootstrap: unknown,
            options: unknown,
          ) => unknown
        ).call(
          bootstrapExports,
          target,
          { id: registration.id, exports: bootstrapExports },
          options,
        );
      },
    };
    globalRecord.__ModuleLoader__ = target;
    const loadScript = async (url: string): Promise<void> => {
      const absolute = new URL(url, input.pageUrl).href;
      let script: string;
      try {
        const response = await fetch(absolute, {
          headers: { cookie: input.cookie },
          signal: AbortSignal.timeout(20000),
        });
        if (!response.ok) throw new Error('client_script_fetch_failed');
        script = await response.text();
      } catch {
        throw new Error('client_script_fetch_failed');
      }
      try {
        vm.runInThisContext(script, { filename: absolute, timeout: 20000 });
      } catch {
        throw new Error('client_script_load_failed');
      }
    };
    const bootstrapBatch = Array.isArray(input.graph.batches)
      ? input.graph.batches
          .filter(isRecord)
          .find((batch) => batch.phase === 'bootstrap' && typeof batch.url === 'string')
      : undefined;
    if (!bootstrapBatch || typeof bootstrapBatch.url !== 'string')
      throw new Error('client_bootstrap_failed');
    await loadScript(bootstrapBatch.url);
    const candidateSystem = (target.create as (options: Record<string, unknown>) => unknown)({
      boot: filteredGraph,
      staticModules,
      loadBundle: (url: string) => loadScript(url),
    });
    interface ClientModuleSystem {
      readonly manifest: {
        readonly plugins: readonly { readonly id: string; readonly immediately: boolean }[];
      };
      readonly loadCache: Map<string, unknown>;
      readonly entries: { start(loader: unknown, manifest: unknown): Promise<void> };
      readonly importError: (id: string) => Error | undefined;
      readonly prefetch: (id: string) => Promise<void>;
      dispose?: () => Promise<void>;
    }
    const system = candidateSystem as ClientModuleSystem;
    if (
      !isRecord(system) ||
      typeof system.prefetch !== 'function' ||
      typeof system.entries?.start !== 'function' ||
      !(system.loadCache instanceof Map) ||
      !Array.isArray(system.manifest?.plugins)
    )
      throw new Error('client_bootstrap_failed');
    const context = new (
      ContextConstructor as new () => {
        plugin(plugin: unknown): Promise<void>;
        get(name: string): unknown;
        loader?: unknown;
        fiber: { dispose(): Promise<void> };
      }
    )();
    await context.plugin(LoaderConstructor);
    const loader = context.loader as
      | {
          internal?: unknown;
          entries(): Iterable<{
            options?: { name?: unknown };
            fiber?: { state?: unknown };
          }>;
          await(): Promise<void>;
        }
      | undefined;
    if (!isRecord(loader) || typeof loader.await !== 'function')
      throw new Error('client_runtime_unavailable');
    loader.internal = system;
    await Promise.all(
      system.manifest.plugins
        .filter((plugin) => plugin.immediately)
        .map((plugin) => system.prefetch(plugin.id).catch(() => undefined)),
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('client_boot_timeout')), 30000);
      timer.unref?.();
    });
    try {
      await Promise.race([
        (async () => {
          await system.entries.start(loader, system.manifest);
          await loader.await();
        })(),
        timeout,
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
    const candidateRecord = system.loadCache.get('dsh-plugin-space');
    const candidateExports =
      isRecord(candidateRecord) && isRecord(candidateRecord.exports)
        ? candidateRecord.exports
        : null;
    const requiredServices =
      candidateExports && Array.isArray(candidateExports.inject)
        ? candidateExports.inject.filter((name): name is string => typeof name === 'string')
        : [];
    const candidateEntries = [...loader.entries()];
    const candidateEntry = candidateEntries.find(
      (entry) => entry.options?.name === 'dsh-plugin-space',
    );
    const slots = context.get('slots');
    const candidateSlots: string[] = [];
    if (
      isRecord(slots) &&
      typeof slots.entries === 'function' &&
      candidateExports &&
      typeof candidateExports.name === 'string'
    ) {
      for (const key of dshClientRequiredSlots) {
        const entries = (slots.entries as (key: string) => unknown)(key);
        if (
          Array.isArray(entries) &&
          entries.some((entry) => {
            if (!isRecord(entry)) return false;
            return (
              entry.module === 'dsh-plugin-space' ||
              entry.registrant === 'dsh-plugin-space' ||
              entry.registrant === candidateExports.name
            );
          })
        )
          candidateSlots.push(key);
      }
    }
    const locale = context.get('locale');
    const localeKey = 'error.genericAction';
    let localeValue = '';
    if (isRecord(locale) && typeof locale.bind === 'function') {
      try {
        const translate = (locale.bind as (namespace: string) => (key: string) => string)('space');
        localeValue = typeof translate === 'function' ? translate(localeKey) : '';
      } catch {
        localeValue = '';
      }
    }
    const moduleErrors: string[] = [];
    for (const id of [...declared, 'dsh-plugin-space']) {
      if (typeof system.importError === 'function' && system.importError(id)) moduleErrors.push(id);
    }
    const checks = validateDshClientBoundaryState({
      requiredInject: declared,
      loadedModules: [...system.loadCache.keys()],
      moduleErrors,
      requiredServices,
      availableServices: requiredServices.filter((name) => context.get(name) !== undefined),
      candidateActive: candidateEntry?.fiber?.state === 2,
      requiredSlots: [...dshClientRequiredSlots],
      candidateSlots,
      localeNamespace: 'space',
      localeKey,
      localeValue,
    });
    await Promise.race([
      context.fiber.dispose().catch(() => undefined),
      delay(3000, null, { ref: false }),
    ]);
    if (typeof system.dispose === 'function')
      await Promise.race([
        system.dispose().catch(() => undefined),
        delay(3000, null, { ref: false }),
      ]);
    return checks;
  } catch (error) {
    if (error instanceof Error && /^[a-z_]+$/u.test(error.message)) throw error;
    throw new Error('client_runtime_failed');
  } finally {
    for (const [name, value] of originalConsole)
      (console as unknown as Record<string, unknown>)[name] = value;
    try {
      Reflect.deleteProperty(globalThis, '__ModuleLoader__');
    } catch {
      /* best effort */
    }
    restoreBrowser();
  }
}

interface HostProbeOptions {
  readonly isolationRoot: string;
  readonly packageRoot: string;
  readonly artifact: string;
  readonly packageVersion: string;
  readonly runtime: HostRuntime;
}

/** Boot one real DSH host against an isolated profile containing the candidate tarball. */
async function isolatedHostAcceptance(options: HostProbeOptions) {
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
      checks.push(
        ...(await validateDshClientRuntime({
          graph,
          manifest: pluginManifest,
          candidateSource: candidateClientSource,
          servedScript,
          pageUrl: session.pageUrl,
          cookie: session.cookie,
          runtime: options.runtime,
        })),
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
    const result = spawnSync(
      process.execPath,
      [path.join(root, 'scripts/lib/release-acceptance.mts')],
      {
        cwd: root,
        encoding: 'utf8',
        timeout: 180000,
        killSignal: 'SIGKILL',
        maxBuffer: 16 * 1024 * 1024,
        env: {
          ...process.env,
          COSPACE_ACCEPTANCE_OPTIONS: JSON.stringify(options),
        },
      },
    );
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

function expectedCompanionVersion(): string {
  const configured = process.env.COSPACE_RELEASE_VERSION;
  if (configured !== undefined && configured !== '') {
    if (!versionPattern.test(configured)) throw new Error('invalid_release_version');
    return configured;
  }
  try {
    const marker: unknown = JSON.parse(
      readFileSync(path.join(root, 'release/cospace-companion-version.json'), 'utf8'),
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

function companionPlatformName(): string {
  const platform = process.platform === 'win32' ? 'windows' : process.platform;
  return `${platform}-${process.arch}`;
}

/** Require one native platform's candidate-bound install and bridge evidence. */
export function verifyCompanionEvidence(
  value: unknown,
  expected: {
    readonly platform: string;
    readonly artifactSha256: string;
    readonly version: string;
  },
) {
  if (!isRecord(value)) throw new Error('invalid_companion_evidence');
  const checks = value.checks;
  if (
    value.schemaVersion !== 1 ||
    value.product !== 'companion' ||
    value.passed !== true ||
    value.platform !== expected.platform ||
    value.version !== expected.version ||
    value.artifactSha256 !== expected.artifactSha256 ||
    !Array.isArray(checks) ||
    checks.some((check) => typeof check !== 'string') ||
    !companionChecks.every((check) => checks.includes(check))
  )
    throw new Error('invalid_companion_evidence');
  return {
    schemaVersion: 1 as const,
    product: 'companion' as const,
    platform: expected.platform,
    version: expected.version,
    artifactSha256: expected.artifactSha256,
    checks: [...companionChecks],
  };
}

function frameReader(stream: Readable) {
  let buffer = Buffer.alloc(0);
  const frames: Buffer[] = [];
  let waiter: { resolve: (value: Buffer) => void; reject: (error: Error) => void } | null = null;
  let failed: Error | null = null;
  const fail = (error: Error) => {
    failed = error;
    if (waiter) {
      const current = waiter;
      waiter = null;
      current.reject(error);
    }
  };
  stream.on('data', (chunk: Buffer | string) => {
    if (failed) return;
    buffer = Buffer.concat([buffer, typeof chunk === 'string' ? Buffer.from(chunk) : chunk]);
    while (buffer.length >= 4) {
      const length = buffer.readUInt32LE(0);
      if (length <= 0 || length > 1024 * 1024) {
        fail(new Error('candidate_bridge_readback'));
        return;
      }
      if (buffer.length < 4 + length) return;
      const frame = Buffer.from(buffer.subarray(4, 4 + length));
      buffer = buffer.subarray(4 + length);
      if (waiter) {
        const current = waiter;
        waiter = null;
        current.resolve(frame);
      } else frames.push(frame);
    }
  });
  stream.on('error', () => fail(new Error('candidate_bridge_readback')));
  stream.on('close', () => {
    if (waiter) fail(new Error('candidate_bridge_readback'));
  });
  return (timeout = 10000) => {
    const queued = frames.shift();
    if (queued) return Promise.resolve(queued);
    if (failed) return Promise.reject(failed);
    return new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiter = null;
        reject(new Error('candidate_bridge_readback'));
      }, timeout);
      waiter = {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
    });
  };
}

function lineReader(stream: Readable) {
  let buffer = '';
  const lines: string[] = [];
  let waiter: { resolve: (value: string) => void; reject: (error: Error) => void } | null = null;
  let failed: Error | null = null;
  const fail = (error: Error) => {
    failed = error;
    if (waiter) {
      const current = waiter;
      waiter = null;
      current.reject(error);
    }
  };
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    if (failed) return;
    buffer += chunk;
    for (;;) {
      const end = buffer.indexOf('\n');
      if (end < 0) break;
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      if (waiter) {
        const current = waiter;
        waiter = null;
        current.resolve(line);
      } else lines.push(line);
    }
  });
  stream.on('error', () => fail(new Error('candidate_bridge_readback')));
  stream.on('close', () => {
    if (waiter) fail(new Error('candidate_bridge_readback'));
  });
  return (timeout = 10000) => {
    const queued = lines.shift();
    if (queued) return Promise.resolve(queued);
    if (failed) return Promise.reject(failed);
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        waiter = null;
        reject(new Error('candidate_bridge_readback'));
      }, timeout);
      waiter = {
        resolve: (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        reject: (error) => {
          clearTimeout(timer);
          reject(error);
        },
      };
    });
  };
}

function writeNativeFrame(stream: Writable, message: unknown) {
  const body = Buffer.from(JSON.stringify(message));
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  stream.write(Buffer.concat([header, body]));
}

async function stopChild(child: ChildProcess | undefined) {
  if (!child) return;
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.stdin?.end();
    } catch {
      /* the child may already be gone */
    }
    const closed = once(child, 'close').then(
      () => undefined,
      () => undefined,
    );
    await Promise.race([closed, delay(1500, undefined, { ref: false })]);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await Promise.race([closed, delay(1000, undefined, { ref: false })]);
    }
  }
}

async function verifyInstalledBridge(
  executable: string,
  origin: string,
  env: NodeJS.ProcessEnv,
  version: string,
) {
  const host = spawn(executable, [origin], { env, stdio: ['pipe', 'pipe', 'ignore'] });
  let mcp: ChildProcess | undefined;
  try {
    if (!host.stdin || !host.stdout) throw new Error('candidate_bridge_readback');
    const hostFrames = frameReader(host.stdout);
    writeNativeFrame(host.stdin, {
      id: 'handshake',
      method: 'ping',
      payload: {
        protocolVersion: 1,
        extensionVersion: '0.1.7',
        minSupportedProtocolVersion: 1,
        maxSupportedProtocolVersion: 1,
      },
    });
    const handshake = JSON.parse((await hostFrames()).toString('utf8')) as unknown;
    if (
      !isRecord(handshake) ||
      handshake.id !== 'handshake' ||
      !isRecord(handshake.result) ||
      handshake.result.companionVersion !== version ||
      handshake.result.extensionOrigin !== origin ||
      typeof handshake.result.negotiatedProtocolVersion !== 'number'
    )
      throw new Error('candidate_bridge_readback');
    mcp = spawn(executable, ['mcp'], { env, stdio: ['pipe', 'pipe', 'ignore'] });
    if (!mcp.stdin || !mcp.stdout) throw new Error('candidate_bridge_readback');
    const mcpLines = lineReader(mcp.stdout);
    mcp.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          clientInfo: { name: 'release-probe', version: '1' },
          capabilities: {},
        },
      }) + '\n',
    );
    const initialized = JSON.parse(await mcpLines()) as unknown;
    if (
      !isRecord(initialized) ||
      initialized.id !== 1 ||
      !isRecord(initialized.result) ||
      !isRecord(initialized.result.serverInfo) ||
      initialized.result.serverInfo.version !== version
    )
      throw new Error('candidate_bridge_readback');
    mcp.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'space_document_read',
          arguments: { id: 'doc-readback', version: 1, from: 0, to: 18 },
        },
      }) + '\n',
    );
    let request: Record<string, unknown> | undefined;
    for (let attempt = 0; attempt < 16; attempt++) {
      const frame = JSON.parse((await hostFrames()).toString('utf8')) as unknown;
      if (isRecord(frame) && frame.kind === 'mcp-status') continue;
      if (isRecord(frame) && frame.kind === 'mcp-request') {
        request = frame;
        break;
      }
      throw new Error('candidate_bridge_readback');
    }
    if (!request) throw new Error('candidate_bridge_readback');
    if (
      !request ||
      typeof request.id !== 'string' ||
      request.method !== 'readReviewDocument' ||
      !isRecord(request.args) ||
      !Array.isArray(request.args.kernelArguments) ||
      request.args.kernelArguments[0] !== 'doc-readback'
    )
      throw new Error('candidate_bridge_readback');
    writeNativeFrame(host.stdin, {
      id: request.id,
      result: {
        id: 'doc-readback',
        title: 'Synthetic',
        content: 'synthetic-readback',
        version: 1,
        suggestions: [],
        comments: [],
      },
    });
    let response: Record<string, unknown> | undefined;
    for (let attempt = 0; attempt < 8; attempt++) {
      const message = JSON.parse(await mcpLines()) as unknown;
      if (isRecord(message) && message.id === 2) {
        response = message;
        break;
      }
    }
    if (
      !response ||
      'error' in response ||
      !JSON.stringify(response).includes('synthetic-readback')
    )
      throw new Error('candidate_bridge_readback');
  } catch (error) {
    if (error instanceof Error && error.message === 'candidate_bridge_readback') throw error;
    throw new Error('candidate_bridge_readback');
  } finally {
    await stopChild(mcp);
    await stopChild(host);
  }
}

async function probeCompanionCandidate(artifact: string, version: string) {
  const executable = path.resolve(artifact);
  let info;
  try {
    info = statSync(executable);
    if (!info.isFile() || info.size === 0) throw new Error('invalid_artifact');
    accessSync(executable, constants.X_OK);
  } catch {
    throw new Error('invalid_artifact');
  }
  const isolationRoot = mkdtempSync(
    path.join(process.platform === 'win32' ? tmpdir() : '/tmp', 'csc-probe-'),
  );
  try {
    const home = path.join(isolationRoot, 'home');
    const temporary = path.join(isolationRoot, 'tmp');
    mkdirSync(home, { recursive: true });
    mkdirSync(temporary, { recursive: true });
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      LOCALAPPDATA: path.join(isolationRoot, 'local-app-data'),
      APPDATA: path.join(isolationRoot, 'app-data'),
      XDG_DATA_HOME: path.join(isolationRoot, 'data'),
      XDG_CONFIG_HOME: path.join(isolationRoot, 'config'),
      TMPDIR: temporary,
      COSPACE_BROWSER_PROFILE: 'release-probe',
    };
    const run = (args: string[], input?: string) =>
      spawnSync(executable, args, {
        env,
        encoding: 'utf8',
        timeout: 20000,
        killSignal: 'SIGKILL',
        maxBuffer: 4 * 1024 * 1024,
        ...(input === undefined ? {} : { input }),
      });
    const reportedVersion = run(['version']);
    if (reportedVersion.error || reportedVersion.status === null)
      throw new Error('invalid_artifact');
    if (reportedVersion.status !== 0 || reportedVersion.stdout.trim() !== version)
      throw new Error('candidate_version_mismatch');
    const init = {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        clientInfo: { name: 'release-probe', version: '1' },
        capabilities: {},
      },
    };
    const mcp = run(['mcp'], JSON.stringify(init) + '\n');
    if (mcp.error || mcp.status === null) throw new Error('candidate_mcp_failed');
    const lines = (mcp.stdout ?? '')
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean);
    let mcpResponse: unknown;
    try {
      mcpResponse = mcp.status === 0 && lines.length === 1 ? JSON.parse(lines[0]!) : undefined;
    } catch {
      mcpResponse = undefined;
    }
    if (
      !isRecord(mcpResponse) ||
      mcpResponse.jsonrpc !== '2.0' ||
      mcpResponse.id !== 1 ||
      !isRecord(mcpResponse.result) ||
      !isRecord(mcpResponse.result.serverInfo) ||
      mcpResponse.result.serverInfo.version !== version
    )
      throw new Error('candidate_mcp_failed');
    const doctor = run(['doctor', '--json']);
    if (doctor.error || doctor.status === null || (doctor.status !== 0 && doctor.status !== 1))
      throw new Error('candidate_doctor_failed');
    let doctorReport: unknown;
    try {
      doctorReport = JSON.parse(doctor.stdout);
    } catch {
      throw new Error('candidate_doctor_failed');
    }
    if (
      !isRecord(doctorReport) ||
      doctorReport.version !== version ||
      typeof doctorReport.executable !== 'string' ||
      !isRecord(doctorReport.runtime) ||
      typeof doctorReport.runtime.state !== 'string'
    )
      throw new Error('candidate_doctor_failed');
    try {
      if (realpathSync(doctorReport.executable) !== realpathSync(executable))
        throw new Error('candidate_doctor_failed');
    } catch {
      throw new Error('candidate_doctor_failed');
    }
    const checks = [
      'test candidate_reports_version ... ok',
      'test candidate_initializes_mcp ... ok',
      'test candidate_doctor_matches ... ok',
    ];
    if (
      process.platform === 'win32' &&
      !(process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_ENVIRONMENT === 'github-hosted')
    )
      throw new Error('disposable_runner_required');
    const extensionId = 'a'.repeat(32);
    const origin = `chrome-extension://${extensionId}/`;
    const hostName = 'com.cospace.review_bridge';
    if (process.platform === 'win32') {
      const application = path.join(env.LOCALAPPDATA!, 'Google/Chrome/Application');
      mkdirSync(application, { recursive: true });
      writeFileSync(path.join(application, 'chrome.exe'), '');
    } else if (process.platform === 'darwin') {
      mkdirSync(path.join(home, 'Library/Application Support/Google/Chrome'), { recursive: true });
    } else {
      mkdirSync(path.join(env.XDG_CONFIG_HOME!, 'google-chrome'), { recursive: true });
    }
    const manifestPath =
      process.platform === 'win32'
        ? path.join(env.LOCALAPPDATA!, 'CoSpace/NativeMessagingHosts', hostName + '.json')
        : process.platform === 'darwin'
          ? path.join(
              home,
              'Library/Application Support/Google/Chrome/NativeMessagingHosts',
              hostName + '.json',
            )
          : path.join(
              env.XDG_CONFIG_HOME!,
              'google-chrome/NativeMessagingHosts',
              hostName + '.json',
            );
    const registryKey = `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${hostName}`;
    let installed = false;
    try {
      const install = run(['install-host', '--browser', 'chrome', '--extension-id', extensionId]);
      if (install.error || install.status !== 0) throw new Error('candidate_native_install');
      installed = true;
      let manifest: unknown;
      try {
        manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      } catch {
        throw new Error('candidate_native_install');
      }
      if (
        !isRecord(manifest) ||
        manifest.name !== hostName ||
        manifest.type !== 'stdio' ||
        typeof manifest.path !== 'string' ||
        !Array.isArray(manifest.allowed_origins) ||
        !manifest.allowed_origins.includes(origin)
      )
        throw new Error('candidate_native_install');
      try {
        if (realpathSync(manifest.path) !== realpathSync(executable))
          throw new Error('candidate_native_install');
      } catch {
        throw new Error('candidate_native_install');
      }
      if (process.platform === 'win32') {
        const registry = spawnSync('reg.exe', ['query', registryKey, '/ve'], {
          env,
          encoding: 'utf8',
          timeout: 10000,
        });
        if (
          registry.status !== 0 ||
          !registry.stdout.toLowerCase().includes(manifestPath.toLowerCase())
        )
          throw new Error('candidate_native_install');
      }
      const installedDoctor = run(['doctor', '--json']);
      if (installedDoctor.error || installedDoctor.status !== 0)
        throw new Error('candidate_native_install');
      let installedReport: unknown;
      try {
        installedReport = JSON.parse(installedDoctor.stdout);
      } catch {
        throw new Error('candidate_native_install');
      }
      if (
        !isRecord(installedReport) ||
        installedReport.ready !== true ||
        installedReport.version !== version ||
        typeof installedReport.executable !== 'string'
      )
        throw new Error('candidate_native_install');
      try {
        if (realpathSync(installedReport.executable) !== realpathSync(executable))
          throw new Error('candidate_native_install');
      } catch {
        throw new Error('candidate_native_install');
      }
      checks.push('test candidate_native_install ... ok');
      await verifyInstalledBridge(executable, origin, env, version);
      checks.push('test candidate_bridge_readback ... ok');
      const uninstall = run(['uninstall-host', '--browser', 'chrome']);
      if (uninstall.error || uninstall.status !== 0) throw new Error('candidate_native_cleanup');
      installed = false;
      if (existsSync(manifestPath)) throw new Error('candidate_native_cleanup');
      if (process.platform === 'win32') {
        const registry = spawnSync('reg.exe', ['query', registryKey, '/ve'], {
          env,
          encoding: 'utf8',
          timeout: 10000,
        });
        if (registry.status === 0) throw new Error('candidate_native_cleanup');
      }
      checks.push('test candidate_native_cleanup ... ok');
    } catch (error) {
      if (
        error instanceof Error &&
        [
          'candidate_native_install',
          'candidate_bridge_readback',
          'candidate_native_cleanup',
        ].includes(error.message)
      )
        throw error;
      throw new Error('candidate_native_install');
    } finally {
      if (installed) {
        try {
          run(['uninstall-host', '--browser', 'chrome']);
        } catch {
          /* best-effort cleanup in the disposable home */
        }
      }
    }
    return { output: checks.join('\n'), exit: 0 };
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
export async function releaseAcceptance(product: string, artifact: string) {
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
      if (floor !== loadDshHostPolicy().minimum.version) throw new Error('host_policy_mismatch');
      if (compareVersions(sourceHost.version, floor) < 0) throw new Error('unsupported_host');
      const result = runDshSourceChecks(prepared.packageRoot, sourceHost);
      output = result.stdout ?? '';
      exit = result.error ? null : result.status;
      const sourceReport = assess(selected, output, exit, digest);
      if (sourceReport.passed) {
        runtime = resolveHostRuntime(sourceHost);
        if (runtime !== null) {
          if (!sourceHost.sha) throw new Error('missing_host_revision');
          verifyHostPolicy(process.env.COSPACE_DSH_ROLE, sourceHost, runtime);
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
    } else if (selected === 'companion') {
      const version = expectedCompanionVersion();
      digest = fingerprint(artifact);
      const result = await probeCompanionCandidate(artifact, version);
      if (fingerprint(artifact) !== digest) throw new Error('artifact_changed');
      output = result.output;
      exit = result.exit;
      const assessed = assess(selected, output, exit, digest);
      report = {
        ...assessed,
        schemaVersion: 1,
        platform: companionPlatformName(),
        version,
        checks: [...companionChecks],
      };
      if (report.passed) reason = 'complete';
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

function parseEvidenceHost(
  host: unknown,
  role: 'minimum' | 'current',
  expectedSha256: string,
  expectedHost: DshHostSpec,
) {
  if (!isRecord(host)) throw new Error('evidence_mismatch');
  if (
    host.role !== role ||
    host.artifactSha256 !== expectedSha256 ||
    !isRecord(host.source) ||
    !isRecord(host.runtime) ||
    !Array.isArray(host.checks) ||
    host.checks.some((name) => typeof name !== 'string') ||
    !runtimeCheckNames.every((name) => (host.checks as unknown[]).includes(name)) ||
    host.source.version !== expectedHost.version ||
    host.source.sha !== expectedHost.sourceSha ||
    host.runtime.version !== expectedHost.version ||
    host.runtime.kind !== 'npm-tarball' ||
    host.runtime.integrity !== expectedHost.runtimeIntegrity ||
    typeof host.runtime.treeSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(host.runtime.treeSha256) ||
    typeof host.runtime.tarballSha256 !== 'string' ||
    !/^[a-f0-9]{64}$/u.test(host.runtime.tarballSha256)
  )
    throw new Error('evidence_mismatch');
  return {
    role,
    source: { version: expectedHost.version, sha: expectedHost.sourceSha },
    runtime: {
      version: expectedHost.version,
      kind: 'npm-tarball' as const,
      integrity: expectedHost.runtimeIntegrity,
      treeSha256: host.runtime.treeSha256,
      tarballSha256: host.runtime.tarballSha256,
    },
    checks: host.checks as string[],
    artifactSha256: expectedSha256,
  };
}

function evidenceHost(
  report: unknown,
  role: 'minimum' | 'current',
  expectedSha256: string,
  expectedHost: DshHostSpec,
) {
  if (!isRecord(report)) throw new Error('evidence_mismatch');
  if (
    report.product !== 'dsh' ||
    report.passed !== true ||
    report.artifactSha256 !== expectedSha256 ||
    report.runtime !== 'passed' ||
    !Array.isArray(report.runtimeChecks) ||
    report.runtimeChecks.some((name) => typeof name !== 'string') ||
    !runtimeCheckNames.every((name) => (report.runtimeChecks as unknown[]).includes(name))
  )
    throw new Error('evidence_mismatch');
  return parseEvidenceHost(
    {
      role,
      source: {
        version: report.sourceHostVersion,
        sha: report.sourceHostSha,
      },
      runtime: {
        version: report.runtimeHostVersion,
        kind: report.runtimeHostKind,
        integrity: report.runtimeHostIntegrity,
        treeSha256: report.runtimeHostTreeSha256,
        tarballSha256: report.runtimeHostTarballSha256,
      },
      checks: report.runtimeChecks,
      artifactSha256: report.artifactSha256,
    },
    role,
    expectedSha256,
    expectedHost,
  );
}

/** Build the cross-job evidence bound to one candidate tarball from both host reports. */
export function writeDshEvidence(env: NodeJS.ProcessEnv = process.env) {
  const expected = evidenceExpectationFromEnv(env);
  const floorPath = env.COSPACE_DSH_FLOOR_REPORT?.trim();
  const currentPath = env.COSPACE_DSH_CURRENT_REPORT?.trim();
  const output = env.COSPACE_DSH_EVIDENCE_OUTPUT?.trim();
  if (!floorPath || !currentPath || !output) throw new Error('missing_evidence_input');
  const policy = loadDshHostPolicy();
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
      evidenceHost(floor, 'minimum', candidate.sha256, policy.minimum),
      evidenceHost(current, 'current', candidate.sha256, policy.current),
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
  const policy = loadDshHostPolicy();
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
  const byRole = new Map<'minimum' | 'current', ReturnType<typeof parseEvidenceHost>>();
  for (const host of evidence.hosts) {
    if (!isRecord(host)) throw new Error('evidence_mismatch');
    const role = host.role;
    if (role !== 'minimum' && role !== 'current') throw new Error('evidence_mismatch');
    if (byRole.has(role)) throw new Error('evidence_mismatch');
    byRole.set(
      role,
      parseEvidenceHost(
        host,
        role,
        candidate.sha256,
        role === 'minimum' ? policy.minimum : policy.current,
      ),
    );
  }
  const minimumHost = byRole.get('minimum');
  const currentHost = byRole.get('current');
  if (!minimumHost || !currentHost) throw new Error('evidence_mismatch');
  const hosts = [minimumHost, currentHost];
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

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const raw = process.env.COSPACE_ACCEPTANCE_OPTIONS;
  if (raw === undefined) throw new Error('missing_acceptance_options');
  const result = await isolatedHostAcceptance(JSON.parse(raw));
  process.stdout.write(JSON.stringify(result));
}
