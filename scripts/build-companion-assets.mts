/**
 * Publish the Rust CoSpace Companion as immutable, versioned static assets.
 *
 * The site is the only download source: the browser extension connects to a
 * Companion binary the Agent installs locally, and neither the page nor the
 * installer may depend on GitHub or npm. This script turns prebuilt binaries
 * into the static tree EdgeOne Makers serves, plus the version manifest the
 * Agent reads:
 *
 * ```text
 * apps/site/downloads/browser-companion/
 *   latest.txt
 *   latest.json
 *   <version>/manifest.json
 *   <version>/cospace-companion-darwin-arm64.tar.gz
 *   <version>/cospace-companion-darwin-arm64.tar.gz.sha256
 *   <version>/cospace-companion-darwin-x64.tar.gz
 *   <version>/cospace-companion-linux-x64.tar.gz
 *   <version>/cospace-companion-linux-arm64.tar.gz
 *   <version>/cospace-companion-windows-x64.zip
 *   <version>/skills/cospace-review/SKILL.md
 *   <version>/skills/cospace-review/SKILL.md.sha256
 * ```
 *
 * Archives are byte-stable: every entry uses a fixed 1980-01-01 timestamp,
 * mode 0755, uid/gid 0 and a sorted, fixed platform order, so rebuilding the
 * same binaries produces the same SHA-256 on any machine. A partial matrix is
 * valid while the platform build matrix is still growing; an empty one is not.
 *
 * `latest.txt` and the `<file>.sha256` sidecars exist for installers that have
 * no JSON parser: one version line and coreutils-format digests respectively.
 *
 * Usage:
 *   node scripts/build-companion-assets.mts [--input <dir>] [--skills <dir>]
 *                                           [--version <semver>] [--output <dir>]
 *
 * `--skills` defaults to `apps/cospace-companion/skill`, the skill the Rust
 * binary embeds; `apps/agent-co-space/dist/skills` is the legacy Node build.
 */
import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { gunzipSync, gzipSync } from 'node:zlib';
import { unzipSync, zipSync } from 'fflate';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Operating systems the Companion is published for. */
export type CompanionOs = 'darwin' | 'linux' | 'windows';
/** CPU architectures the Companion is published for. */
export type CompanionArch = 'arm64' | 'x64';
/** Archive container used for one platform. */
export type CompanionFormat = 'tar.gz' | 'zip';

/** One supported Companion build target. */
export interface CompanionPlatform {
  readonly os: CompanionOs;
  readonly arch: CompanionArch;
  readonly format: CompanionFormat;
  /** Executable file name inside the input directory and inside the archive. */
  readonly binary: string;
}

/** One downloadable archive described by the version manifest. */
export interface CompanionAsset {
  readonly os: CompanionOs;
  readonly arch: CompanionArch;
  readonly format: CompanionFormat;
  /** File name relative to the version directory. */
  readonly file: string;
  readonly sha256: string;
  readonly size: number;
  /** Entry point inside the archive; `.exe` on Windows. */
  readonly binary: string;
}

/** One static skill file published beside the binaries. */
export interface CompanionSkill {
  readonly name: string;
  readonly path: string;
  readonly sha256: string;
}

/** The version manifest an Agent reads before installing anything. */
export interface CompanionManifest {
  readonly schemaVersion: 1;
  readonly companionVersion: string;
  readonly bridgeProtocol: { readonly min: number; readonly max: number };
  readonly skills: CompanionSkill[];
  readonly assets: CompanionAsset[];
}

/** The stable version pointer that Agent instructions resolve first. */
export interface CompanionLatestManifest {
  readonly schemaVersion: 1;
  readonly companionVersion: string;
  /** Version manifest path relative to the browser-companion directory. */
  readonly manifest: string;
}

/**
 * Published platforms in manifest order.
 *
 * Order is part of the output contract: it keeps `manifest.json` byte-stable
 * across rebuilds and machine-independent.
 */
export const COMPANION_PLATFORMS: readonly CompanionPlatform[] = [
  { os: 'darwin', arch: 'arm64', format: 'tar.gz', binary: 'cospace-companion' },
  { os: 'darwin', arch: 'x64', format: 'tar.gz', binary: 'cospace-companion' },
  { os: 'linux', arch: 'x64', format: 'tar.gz', binary: 'cospace-companion' },
  { os: 'linux', arch: 'arm64', format: 'tar.gz', binary: 'cospace-companion' },
  { os: 'windows', arch: 'x64', format: 'zip', binary: 'cospace-companion.exe' },
];

/** Name of the CoSpace review skill published beside the binaries. */
export const COMPANION_SKILL_NAME = 'cospace-review';
/** Skill path relative to the version directory. */
export const COMPANION_SKILL_PATH = `skills/${COMPANION_SKILL_NAME}/SKILL.md`;
/** Manifest of the bridge protocol the Companion speaks; see the design doc. */
export const COMPANION_BRIDGE_PROTOCOL = { min: 1, max: 1 } as const;

const SEMVER = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const SHA256 = /^[0-9a-f]{64}$/;
const TAR_BLOCK = 512;
/** 1980-01-01T00:00:00Z, the epoch both tar and MS-DOS can represent. */
const TAR_MTIME_SECONDS = 315_532_800;
/**
 * ZIP timestamps are stored as *local* calendar fields. Building the date from
 * local components keeps the DOS fields identical in every time zone.
 */
const ZIP_MTIME_MS = new Date(1980, 0, 1, 0, 0, 0).getTime();

/** SHA-256 of one file or archive, as lowercase hex. */
export function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/** Validate a Companion SemVer before it becomes a directory or URL segment. */
export function assertCompanionVersion(value: unknown): string {
  if (typeof value !== 'string' || !SEMVER.test(value))
    throw new Error(`companion version must look like 0.3.4; received ${JSON.stringify(value)}`);
  return value;
}

/**
 * Reject manifest paths that could escape the version directory or reach
 * another host. Manifests may only carry plain relative POSIX paths.
 */
export function assertRelativePath(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 1024)
    throw new Error(`${label} must be a non-empty relative path`);
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(value))
    throw new Error(`${label} must not be an absolute URL: ${JSON.stringify(value)}`);
  if (value.startsWith('/') || value.startsWith('\\'))
    throw new Error(`${label} must be relative: ${JSON.stringify(value)}`);
  if (value.includes('\\'))
    throw new Error(`${label} must use "/" separators: ${JSON.stringify(value)}`);
  // Control characters, query strings and fragments would change the URL or
  // the filesystem meaning of a path the page links to.
  if (/[\u0000-\u001f\u007f?#]/.test(value))
    throw new Error(`${label} contains characters that are not allowed in a path`);
  for (const segment of value.split('/')) {
    if (segment === '' || segment === '.' || segment === '..')
      throw new Error(`${label} must not contain empty, "." or ".." segments`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function expectRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must be a JSON object`);
  return value;
}

function expectString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0)
    throw new Error(`${label} must be a non-empty string`);
  return value;
}

function expectDigest(value: unknown, label: string): string {
  const digest = expectString(value, label);
  if (!SHA256.test(digest)) throw new Error(`${label} must be a lowercase SHA-256 hex digest`);
  return digest;
}

function expectPositiveInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0)
    throw new Error(`${label} must be a positive integer`);
  return value;
}

function platformFor(os: unknown, arch: unknown, format: unknown): CompanionPlatform {
  const platform = COMPANION_PLATFORMS.find(
    (candidate) => candidate.os === os && candidate.arch === arch && candidate.format === format,
  );
  if (!platform)
    throw new Error(
      `unsupported platform ${JSON.stringify(os)}/${JSON.stringify(arch)} with format ${JSON.stringify(format)}`,
    );
  return platform;
}

/**
 * Validate a version manifest read from disk or HTTP.
 *
 * Every string that becomes a path is checked here, so callers can rely on
 * relative, escape-free paths afterwards.
 */
export function parseCompanionManifest(value: unknown): CompanionManifest {
  const record = expectRecord(value, 'manifest');
  if (record.schemaVersion !== 1) throw new Error('manifest.schemaVersion must be 1');
  const companionVersion = assertCompanionVersion(record.companionVersion);

  const protocol = expectRecord(record.bridgeProtocol, 'manifest.bridgeProtocol');
  const min = expectPositiveInteger(protocol.min, 'manifest.bridgeProtocol.min');
  const max = expectPositiveInteger(protocol.max, 'manifest.bridgeProtocol.max');
  if (max < min) throw new Error('manifest.bridgeProtocol.max must not be below min');

  const skillEntries = record.skills;
  if (!Array.isArray(skillEntries) || skillEntries.length === 0)
    throw new Error('manifest.skills must be a non-empty array');
  const skillNames = new Set<string>();
  const skills = skillEntries.map((entry, index): CompanionSkill => {
    const skill = expectRecord(entry, `manifest.skills[${index}]`);
    const name = expectString(skill.name, `manifest.skills[${index}].name`);
    const skillPath = assertRelativePath(skill.path, `manifest.skills[${index}].path`);
    if (!skillPath.startsWith('skills/'))
      throw new Error(`manifest.skills[${index}].path must stay under skills/`);
    if (skillNames.has(name)) throw new Error(`manifest.skills repeats ${JSON.stringify(name)}`);
    skillNames.add(name);
    return {
      name,
      path: skillPath,
      sha256: expectDigest(skill.sha256, `manifest.skills[${index}].sha256`),
    };
  });

  const assetEntries = record.assets;
  if (!Array.isArray(assetEntries) || assetEntries.length === 0)
    throw new Error('manifest.assets must be a non-empty array');
  const files = new Set<string>();
  const platforms = new Set<string>();
  const assets = assetEntries.map((entry, index): CompanionAsset => {
    const asset = expectRecord(entry, `manifest.assets[${index}]`);
    const platform = platformFor(asset.os, asset.arch, asset.format);
    const key = `${platform.os}-${platform.arch}`;
    if (platforms.has(key)) throw new Error(`manifest.assets repeats platform ${key}`);
    platforms.add(key);
    const file = assertRelativePath(asset.file, `manifest.assets[${index}].file`);
    if (!file.startsWith(`cospace-companion-${key}.`))
      throw new Error(`manifest.assets[${index}].file must be named cospace-companion-${key}.*`);
    if (files.has(file)) throw new Error(`manifest.assets repeats file ${JSON.stringify(file)}`);
    files.add(file);
    const binary = expectString(asset.binary, `manifest.assets[${index}].binary`);
    if (binary !== platform.binary)
      throw new Error(
        `manifest.assets[${index}].binary must be ${JSON.stringify(platform.binary)} for ${key}`,
      );
    const digest = expectDigest(asset.sha256, `manifest.assets[${index}].sha256`);
    const size = expectPositiveInteger(asset.size, `manifest.assets[${index}].size`);
    return {
      os: platform.os,
      arch: platform.arch,
      format: platform.format,
      file,
      sha256: digest,
      size,
      binary,
    };
  });

  return {
    schemaVersion: 1,
    companionVersion,
    bridgeProtocol: { min, max },
    skills,
    assets,
  };
}

/** Validate the `latest.json` version pointer. */
export function parseCompanionLatest(value: unknown): CompanionLatestManifest {
  const record = expectRecord(value, 'latest.json');
  if (record.schemaVersion !== 1) throw new Error('latest.json.schemaVersion must be 1');
  return {
    schemaVersion: 1,
    companionVersion: assertCompanionVersion(record.companionVersion),
    manifest: assertRelativePath(record.manifest, 'latest.json.manifest'),
  };
}

/** Use the release markers to avoid publishing a different version than the product advertises. */
export async function readCompanionVersionMarker(): Promise<string> {
  const markerPath = path.join(root, 'release/agent-co-space-version.json');
  const parsed: unknown = JSON.parse(await readFile(markerPath, 'utf8'));
  return assertCompanionVersion(expectRecord(parsed, markerPath).version);
}

/**
 * File name of one platform archive inside the version directory.
 *
 * @param platform published target
 */
export function archiveFileName(platform: CompanionPlatform): string {
  return `cospace-companion-${platform.os}-${platform.arch}.${platform.format}`;
}

/**
 * Deterministic ustar archive, gzip-compressed.
 *
 * The repository ships one tarball writer (see `test/release-install.test.ts`);
 * this one is small on purpose so the bytes stay reviewable and stable.
 */
export function createTarGz(name: string, data: Uint8Array, mode = 0o755): Buffer {
  if (Buffer.byteLength(name, 'latin1') > 100)
    throw new Error(`tar entry name is too long: ${name}`);
  const header = Buffer.alloc(TAR_BLOCK);
  header.write(name, 0, 100, 'latin1');
  header.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 'latin1'); // mode
  header.write('0000000\0', 108, 'latin1'); // uid
  header.write('0000000\0', 116, 'latin1'); // gid
  header.write(`${data.length.toString(8).padStart(11, '0')}\0`, 124, 'latin1'); // size
  header.write(`${TAR_MTIME_SECONDS.toString(8).padStart(11, '0')}\0`, 136, 'latin1'); // mtime
  header.write('        ', 148, 'latin1'); // checksum, computed below
  header.write('0', 156, 'latin1'); // regular file
  header.write('ustar\0', 257, 'latin1');
  header.write('00', 263, 'latin1');
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');

  const padding = Buffer.alloc((TAR_BLOCK - (data.length % TAR_BLOCK)) % TAR_BLOCK);
  const tar = Buffer.concat([
    header,
    Buffer.from(data),
    padding,
    Buffer.alloc(TAR_BLOCK * 2), // end-of-archive marker
  ]);
  const gzip = gzipSync(tar, { level: 9 });
  // zlib writes a platform-specific OS byte and its own MTIME. Pin both so the
  // archive digest does not depend on the machine that built it.
  if (gzip[0] !== 0x1f || gzip[1] !== 0x8b || gzip[2] !== 0x08 || gzip[3] !== 0)
    throw new Error('unexpected gzip header; cannot make the archive deterministic');
  gzip.fill(0, 4, 8); // MTIME
  gzip[9] = 0xff; // OS: unknown
  return Buffer.from(gzip);
}

/** Deterministic single-entry zip archive (MS-DOS attributes, fixed timestamp). */
export function createZip(name: string, data: Uint8Array): Buffer {
  const zipped = zipSync({ [name]: [data, { mtime: ZIP_MTIME_MS, os: 0, level: 9 }] });
  return Buffer.from(zipped);
}

/** File name part of a relative path that always uses "/" separators. */
function baseName(relativePath: string): string {
  return relativePath.slice(relativePath.lastIndexOf('/') + 1);
}

/**
 * Coreutils `sha256sum` line: lowercase digest, two spaces, base name, newline.
 * Installers without a JSON parser read this instead of `manifest.json`.
 */
export function sha256Sidecar(digest: string, relativePath: string): string {
  return `${digest}  ${baseName(relativePath)}\n`;
}

function tarString(block: Uint8Array, offset: number, length: number): string {
  const field = block.subarray(offset, offset + length);
  const end = field.indexOf(0);
  return Buffer.from(field.subarray(0, end < 0 ? field.length : end)).toString('latin1');
}

function tarOctal(block: Uint8Array, offset: number, length: number, label: string): number {
  const text = tarString(block, offset, length).trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) throw new Error(`${label} has a malformed octal field`);
  return Number.parseInt(text, 8);
}

/** Raw entries of a tar.gz archive written by {@link createTarGz}. */
function readTarGzEntries(
  archive: Uint8Array,
): { name: string; mode: number; type: string; data: Uint8Array }[] {
  const tar = new Uint8Array(gunzipSync(archive));
  const entries: { name: string; mode: number; type: string; data: Uint8Array }[] = [];
  for (let offset = 0; offset + TAR_BLOCK <= tar.length;) {
    const header = tar.subarray(offset, offset + TAR_BLOCK);
    if (header.every((byte) => byte === 0)) break; // end-of-archive marker
    const name = tarString(header, 0, 100);
    const mode = tarOctal(header, 100, 8, `${name || 'tar entry'} mode`);
    const size = tarOctal(header, 124, 12, `${name || 'tar entry'} size`);
    const type = tarString(header, 156, 1) || '0';
    const start = offset + TAR_BLOCK;
    entries.push({ name, mode, type, data: tar.subarray(start, start + size) });
    offset = start + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
  }
  return entries;
}

/**
 * Read the Companion binary out of one published archive.
 *
 * The archive must hold exactly that entry at its root, and a tar member must
 * be executable, so `tar -xzf <archive> -C <dir>` yields `<dir>/<binary>`
 * directly. Used by verification and by the release fetch, which means a
 * published archive that cannot be installed is rejected before it is served.
 *
 * @param archive archive bytes
 * @param asset manifest entry describing the expected entry point
 */
export function readCompanionArchiveBinary(
  archive: Uint8Array,
  asset: Pick<CompanionAsset, 'file' | 'format' | 'binary'>,
): Uint8Array {
  if (asset.format === 'zip') {
    const entries = unzipSync(archive);
    const names = Object.keys(entries);
    if (names.length !== 1 || names[0] !== asset.binary)
      throw new Error(
        `${asset.file} must contain only ${asset.binary} at the archive root; found ${names.join(', ') || 'nothing'}`,
      );
    const binary = entries[asset.binary];
    if (!binary) throw new Error(`${asset.file} does not contain ${asset.binary}`);
    return binary;
  }
  const entries = readTarGzEntries(archive);
  const entry = entries.find((candidate) => candidate.name === asset.binary);
  if (entries.length !== 1 || !entry)
    throw new Error(
      `${asset.file} must contain only ${asset.binary} at the archive root; found ${entries.map((candidate) => candidate.name).join(', ') || 'nothing'}`,
    );
  if (entry.type !== '0' && entry.type !== '')
    throw new Error(`${asset.file}: ${asset.binary} is not a regular file`);
  if ((entry.mode & 0o777) !== 0o755)
    throw new Error(
      `${asset.file}: ${asset.binary} must be mode 0755; found 0${(entry.mode & 0o777).toString(8)}`,
    );
  return entry.data;
}

/** One platform that had no prebuilt binary in the input directory. */
export interface SkippedPlatform {
  readonly platform: CompanionPlatform;
  readonly reason: string;
}

/** Inputs for {@link buildCompanionAssets}. */
export interface BuildCompanionAssetsOptions {
  /** Directory of prebuilt binaries laid out as `<os>-<arch>/cospace-companion(.exe)`. */
  readonly input: string;
  /** Directory holding `cospace-review/SKILL.md`. */
  readonly skills: string;
  readonly version: string;
  /** Directory receiving `<version>/` and `latest.json`. */
  readonly output: string;
}

/** Result of one asset build. */
export interface BuildCompanionAssetsResult {
  readonly version: string;
  /** Absolute path of the version directory. */
  readonly directory: string;
  readonly manifest: CompanionManifest;
  readonly skipped: readonly SkippedPlatform[];
}

/** Read a file, returning undefined when it does not exist. */
async function readIfExists(file: string): Promise<Buffer | undefined> {
  try {
    const info = await stat(file);
    if (!info.isFile()) throw new Error(`${file} is not a regular file`);
    return await readFile(file);
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')
      return undefined;
    throw error;
  }
}

/**
 * Generate the version directory, its manifest, and `latest.json`.
 *
 * @param options input, skill, version and output locations
 */
export async function buildCompanionAssets(
  options: BuildCompanionAssetsOptions,
): Promise<BuildCompanionAssetsResult> {
  const version = assertCompanionVersion(options.version);
  const skillSource = path.join(options.skills, COMPANION_SKILL_NAME, 'SKILL.md');
  const skillBytes = await readIfExists(skillSource);
  if (!skillBytes)
    throw new Error(
      `Cannot find ${path.relative(root, skillSource)}. The Rust crate keeps it in apps/cospace-companion/skill; refresh it with \`npm run sync:companion-skill\`, or pass --skills <directory>.`,
    );

  const directory = path.join(options.output, version);
  await rm(directory, { recursive: true, force: true });
  await mkdir(path.join(directory, 'skills', COMPANION_SKILL_NAME), { recursive: true });

  const assets: CompanionAsset[] = [];
  const skipped: SkippedPlatform[] = [];
  for (const platform of COMPANION_PLATFORMS) {
    const binaryPath = path.join(options.input, `${platform.os}-${platform.arch}`, platform.binary);
    const binary = await readIfExists(binaryPath);
    if (!binary) {
      skipped.push({
        platform,
        reason: `no ${platform.binary} in ${path.relative(root, path.dirname(binaryPath))}`,
      });
      continue;
    }
    if (binary.length === 0) throw new Error(`${binaryPath} is empty`);
    const archive =
      platform.format === 'zip'
        ? createZip(platform.binary, binary)
        : createTarGz(platform.binary, binary);
    const file = archiveFileName(platform);
    await writeFile(path.join(directory, file), archive);
    const digest = sha256Hex(archive);
    // Round-trip the archive now: a published file that does not extract to
    // `<binary>` at its root, mode 0755, must never reach the site.
    const installed = readCompanionArchiveBinary(archive, {
      file,
      format: platform.format,
      binary: platform.binary,
    });
    if (sha256Hex(installed) !== sha256Hex(binary))
      throw new Error(`${file} does not round-trip ${platform.binary}`);
    await writeFile(path.join(directory, `${file}.sha256`), sha256Sidecar(digest, file));
    assets.push({
      os: platform.os,
      arch: platform.arch,
      format: platform.format,
      file,
      sha256: digest,
      size: archive.length,
      binary: platform.binary,
    });
  }

  if (assets.length === 0)
    throw new Error(
      `No Companion binaries under ${path.relative(root, options.input) || options.input}. Expected <os>-<arch>/cospace-companion(.exe); build the crate for at least one target.`,
    );

  const skillDigest = sha256Hex(skillBytes);
  await writeFile(path.join(directory, ...COMPANION_SKILL_PATH.split('/')), skillBytes);
  await writeFile(
    path.join(directory, `${COMPANION_SKILL_PATH}.sha256`),
    sha256Sidecar(skillDigest, COMPANION_SKILL_PATH),
  );
  const manifest: CompanionManifest = {
    schemaVersion: 1,
    companionVersion: version,
    bridgeProtocol: { min: COMPANION_BRIDGE_PROTOCOL.min, max: COMPANION_BRIDGE_PROTOCOL.max },
    skills: [{ name: COMPANION_SKILL_NAME, path: COMPANION_SKILL_PATH, sha256: skillDigest }],
    assets,
  };
  await writeFile(path.join(directory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);

  const latest: CompanionLatestManifest = {
    schemaVersion: 1,
    companionVersion: version,
    manifest: `${version}/manifest.json`,
  };
  await mkdir(options.output, { recursive: true });
  await writeFile(path.join(options.output, 'latest.json'), `${JSON.stringify(latest, null, 2)}\n`);
  // Plain-text pointer for installers that must not depend on a JSON parser.
  await writeFile(path.join(options.output, 'latest.txt'), `${version}\n`);

  return { version, directory, manifest, skipped };
}

/** Data the site build renders, read from a finished downloads tree. */
export interface CompanionDownloads {
  readonly version: string;
  /** Absolute path of the browser-companion directory this data came from. */
  readonly directory: string;
  readonly manifest: CompanionManifest;
}

/**
 * Read and validate `<downloads>/latest.json` and the manifest it points at.
 *
 * @param directory browser-companion directory, e.g. `apps/site/downloads/browser-companion`
 */
export async function readCompanionDownloads(
  directory: string,
): Promise<CompanionDownloads | undefined> {
  const latestPath = path.join(directory, 'latest.json');
  const latestBytes = await readIfExists(latestPath);
  if (!latestBytes) return undefined;
  let latest: CompanionLatestManifest;
  try {
    latest = parseCompanionLatest(JSON.parse(latestBytes.toString('utf8')));
  } catch (error) {
    throw new Error(
      `${path.relative(root, latestPath)} is invalid (${error instanceof Error ? error.message : String(error)}). Re-run \`node scripts/build-companion-assets.mts\`.`,
    );
  }
  if (latest.manifest !== `${latest.companionVersion}/manifest.json`)
    throw new Error(
      `${path.relative(root, latestPath)} must point at ${latest.companionVersion}/manifest.json`,
    );
  const manifestPath = path.join(directory, ...latest.manifest.split('/'));
  const manifestBytes = await readIfExists(manifestPath);
  if (!manifestBytes)
    throw new Error(
      `${path.relative(root, manifestPath)} is missing; the downloads tree is incomplete. Re-run \`node scripts/fetch-companion-assets.mts\` or \`node scripts/build-companion-assets.mts\`.`,
    );
  const manifest = parseCompanionManifest(JSON.parse(manifestBytes.toString('utf8')));
  if (manifest.companionVersion !== latest.companionVersion)
    throw new Error(
      `${path.relative(root, latestPath)} points at version ${latest.companionVersion} but the manifest declares ${manifest.companionVersion}`,
    );
  return { version: latest.companionVersion, directory, manifest };
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      input: { type: 'string' },
      skills: { type: 'string' },
      version: { type: 'string' },
      output: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  const version = values.version ?? (await readCompanionVersionMarker());
  const result = await buildCompanionAssets({
    input: path.resolve(root, values.input ?? 'artifacts/companion'),
    skills: path.resolve(root, values.skills ?? 'apps/cospace-companion/skill'),
    version,
    output: path.resolve(root, values.output ?? 'apps/site/downloads/browser-companion'),
  });

  console.log(
    `Companion ${result.version} assets at ${path.relative(root, result.directory) || result.directory}`,
  );
  console.log('platform        format  size      sha256');
  for (const asset of result.manifest.assets) {
    const label = `${asset.os}-${asset.arch}`.padEnd(15);
    console.log(
      `${label} ${asset.format.padEnd(7)} ${formatSize(asset.size).padEnd(9)} ${asset.sha256.slice(0, 16)}`,
    );
  }
  for (const skip of result.skipped)
    console.log(`skipped ${skip.platform.os}-${skip.platform.arch}: ${skip.reason}`);
  for (const skill of result.manifest.skills)
    console.log(`skill ${skill.name}: ${skill.path} ${skill.sha256.slice(0, 16)}`);
  console.log(`latest.json points at ${result.version}/manifest.json`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    console.error(
      `build-companion-assets: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
