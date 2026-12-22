/**
 * Populate `apps/site/downloads` from a published GitHub Release.
 *
 * EdgeOne Makers builds the site without a Rust toolchain, so it cannot run
 * `cargo`. By default this script resolves the latest published Companion
 * release from GitHub (never an unpublished version marker), verifies every
 * archive against the release manifest, extracts the binaries, and then runs
 * the same layout and manifest generation as `build-companion-assets.mts`. The
 * result is the static tree Makers serves beside the page.
 *
 * Usage:
 *   node scripts/fetch-companion-assets.mts                 # latest published release
 *   node scripts/fetch-companion-assets.mts --check         # report availability only
 *   node scripts/fetch-companion-assets.mts --tag companion-v0.3.8
 *   node scripts/fetch-companion-assets.mts --base https://mirror.example/companion/v0.3.4
 *   node scripts/fetch-companion-assets.mts --skills apps/cospace-companion/skill
 *
 * The download source must be reachable from the build environment. When
 * GitHub is not reachable (or is rate limited), pass `--base` with a flat
 * mirror that serves the release assets, or commit the built tree instead.
 */
import { readFile, chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  assertCompanionVersion,
  buildCompanionAssets,
  COMPANION_PLATFORMS,
  COMPANION_SKILL_NAME,
  parseCompanionManifest,
  readCompanionArchiveBinary,
  readCompanionVersionMarker,
  sha256Hex,
  type CompanionManifest,
} from './build-companion-assets.mts';
import { verifyInstallerManifest } from './verify-companion-assets.mts';
import { verifySignedUpdateMetadata } from './verify-companion-update.mts';
import { compareVersions } from './compare-semver.mts';

const root = path.resolve(import.meta.dirname, '..');
/** Repository that publishes the Companion release. */
const DEFAULT_REPOSITORY = 'hanfang5057-byte/co-space';
/** Asset name of the flattened skill file inside the release. */
const RELEASE_SKILL_ASSET = 'SKILL.md';
const TAG_PREFIX = 'companion-v';
const LEGACY_TAG_PREFIX = 'browser-companion-v';

/** One release asset as reported by the GitHub REST API. */
interface ReleaseAsset {
  readonly name: string;
  readonly url: string;
}

/** A release listing is optional when `--base` names a flat mirror directly. */
interface Release {
  readonly tag: string;
  /** Absolute download base; individual files are addressed as `<base>/<name>`. */
  readonly base: string;
  readonly assets?: ReadonlyMap<string, ReleaseAsset>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Include the underlying socket error so a failed download is actionable. */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message;
}

function expectString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0)
    throw new Error(`${label} must be a non-empty string`);
  return value;
}

function requestHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'cospace-companion-assets',
  };
  // Optional: only used to avoid the unauthenticated rate limit.
  const token = process.env.GITHUB_TOKEN;
  if (token) headers.Authorization = `Bearer ${token}`;
  return headers;
}

async function request(url: string, what: string, method = 'GET'): Promise<Response> {
  try {
    return await fetch(url, {
      headers: requestHeaders(),
      method,
      redirect: 'follow',
      signal: AbortSignal.timeout(60_000),
    });
  } catch (error) {
    throw new Error(
      `cannot reach ${url} while trying to ${what} (${describeError(error)}). ` +
        'Check the build network, set GITHUB_TOKEN, or pass --base with a reachable mirror.',
    );
  }
}

async function download(url: string, what: string): Promise<Uint8Array> {
  const response = await request(url, `download ${what}`);
  if (!response.ok)
    throw new Error(`HTTP ${response.status} while downloading ${what} from ${url}`);
  return new Uint8Array(await response.arrayBuffer());
}

async function optionalSignedFile(
  release: Release,
  name: string,
  max: number,
): Promise<Uint8Array | undefined> {
  if (release.assets && !release.assets.has(name)) return undefined;
  const url = release.assets?.get(name)?.url ?? `${release.base}/${name}`;
  const response = await request(url, `download ${name}`);
  if (response.status === 404 && !release.assets) return undefined;
  if (!response.ok || !response.body)
    throw new Error(`cannot download ${name}: HTTP ${response.status}`);
  const declared = response.headers.get('content-length');
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > max))
    throw new Error(`${name} exceeds size limit`);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) break;
      size += result.value.length;
      if (size > max) throw new Error(`${name} exceeds size limit`);
      chunks.push(result.value);
    }
  } finally {
    await reader.cancel();
  }
  return Buffer.concat(chunks);
}

/** GitHub API origin, overridable only for isolated tests. */
function githubApiBase(): string {
  return (process.env.GITHUB_API_URL ?? 'https://api.github.com').replace(/\/+$/u, '');
}

/** Read the release listing for one tag from the GitHub REST API. */
async function loadRelease(repository: string, tag: string): Promise<Release> {
  const url = `${githubApiBase()}/repos/${repository}/releases/tags/${encodeURIComponent(tag)}`;
  const response = await request(url, `read release ${tag}`);
  if (response.status === 404)
    throw new Error(
      `Release ${tag} was not found in ${repository} (HTTP 404). Publish it with the "Release: Companion" workflow, or pass --base with a mirror that serves the release assets.`,
    );
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  const payload: unknown = JSON.parse(await response.text());
  if (!isRecord(payload) || !Array.isArray(payload.assets))
    throw new Error(`${url} did not return a release with an assets array`);
  const assets = new Map<string, ReleaseAsset>();
  for (const entry of payload.assets) {
    if (!isRecord(entry)) throw new Error(`${url} returned a malformed asset entry`);
    const name = expectString(entry.name, 'release asset name');
    assets.set(name, {
      name,
      url: expectString(entry.browser_download_url, `release asset ${name} download URL`),
    });
  }
  return { tag, base: `https://github.com/${repository}/releases/download/${tag}`, assets };
}

/** Select the highest stable, non-draft Companion release from a releases listing. */
export function selectLatestPublishedCompanionRelease(
  releases: unknown,
): { tag: string; version: string } | null {
  if (!Array.isArray(releases)) throw new Error('GitHub releases response must be an array');
  let latest: { tag: string; version: string } | null = null;
  for (const entry of releases) {
    if (!isRecord(entry) || entry.draft !== false || entry.prerelease === true) continue;
    const tag = entry.tag_name;
    if (typeof tag !== 'string') continue;
    const prefix = tag.startsWith(TAG_PREFIX)
      ? TAG_PREFIX
      : tag.startsWith(LEGACY_TAG_PREFIX)
        ? LEGACY_TAG_PREFIX
        : undefined;
    if (!prefix) continue;
    const version = tag.slice(prefix.length);
    try {
      assertCompanionVersion(version);
    } catch {
      continue;
    }
    if (latest === null || compareVersions(version, latest.version) > 0) {
      latest = { tag, version };
    }
  }
  return latest;
}

/** Resolve and read the latest published Companion release from GitHub. */
export async function loadLatestPublishedRelease(
  repository: string,
): Promise<Release & { version: string }> {
  const url = `${githubApiBase()}/repos/${repository}/releases?per_page=100`;
  const response = await request(url, 'list published releases');
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${url}`);
  const payload: unknown = JSON.parse(await response.text());
  const selected = selectLatestPublishedCompanionRelease(payload);
  if (!selected) throw new Error(`No published Companion release was found in ${repository}`);
  const release = await loadRelease(repository, selected.tag);
  return { ...release, version: selected.version };
}

function parseTagOption(
  tagValue: string,
  versionValue: string | undefined,
): { tag: string; version: string } {
  const prefix = tagValue.startsWith(LEGACY_TAG_PREFIX)
    ? LEGACY_TAG_PREFIX
    : tagValue.startsWith(TAG_PREFIX)
      ? TAG_PREFIX
      : undefined;
  if (!prefix)
    throw new Error(
      `--tag must start with ${TAG_PREFIX} (or legacy ${LEGACY_TAG_PREFIX}); received ${JSON.stringify(tagValue)}`,
    );
  const derived = tagValue.slice(prefix.length);
  const version = assertCompanionVersion(versionValue ?? derived);
  if (version !== derived)
    throw new Error(`--tag ${tagValue} does not match --version ${versionValue}`);
  return { tag: tagValue, version };
}

/** Write one extracted binary where `buildCompanionAssets` expects it. */
async function stageBinary(
  directory: string,
  platform: { os: string; arch: string; binary: string },
  bytes: Uint8Array,
): Promise<void> {
  const target = path.join(directory, `${platform.os}-${platform.arch}`, platform.binary);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, bytes);
  await chmod(target, 0o755);
}

/** Download, verify and extract every archive the release manifest lists. */
async function extractRelease(
  release: Release,
  manifest: CompanionManifest,
  companionDirectory: string,
): Promise<void> {
  for (const asset of manifest.assets) {
    const url = release.assets?.get(asset.file)?.url ?? `${release.base}/${asset.file}`;
    const bytes = await download(url, asset.file);
    if (bytes.byteLength !== asset.size)
      throw new Error(
        `${asset.file}: released size is ${bytes.byteLength} bytes, manifest says ${asset.size}`,
      );
    const digest = sha256Hex(bytes);
    if (digest !== asset.sha256)
      throw new Error(`${asset.file}: released sha256 is ${digest}, manifest says ${asset.sha256}`);
    const platform = COMPANION_PLATFORMS.find(
      (candidate) =>
        candidate.os === asset.os &&
        candidate.arch === asset.arch &&
        candidate.format === asset.format,
    );
    if (!platform) throw new Error(`${asset.file}: unsupported platform in the release`);
    const binary = readCompanionArchiveBinary(bytes, asset);
    await stageBinary(companionDirectory, platform, binary);
    console.log(`extracted ${platform.os}-${platform.arch}/${platform.binary}`);
  }
}

/** Fetch the flattened skill asset and verify it against the manifest. */
async function stageSkill(
  release: Release,
  manifest: CompanionManifest,
  skillsDirectory: string,
): Promise<void> {
  const expected = manifest.skills.find((skill) => skill.name === COMPANION_SKILL_NAME);
  if (!expected)
    throw new Error(`release manifest does not list the ${COMPANION_SKILL_NAME} skill`);
  const url =
    release.assets?.get(RELEASE_SKILL_ASSET)?.url ?? `${release.base}/${RELEASE_SKILL_ASSET}`;
  const bytes = await download(url, RELEASE_SKILL_ASSET);
  const digest = sha256Hex(bytes);
  if (digest !== expected.sha256)
    throw new Error(
      `${RELEASE_SKILL_ASSET}: released sha256 is ${digest}, manifest says ${expected.sha256}`,
    );
  // `buildCompanionAssets` reads `<skills>/<name>/SKILL.md`; the release asset
  // is flattened, so stage it back into the directory shape the builder wants.
  const target = path.join(skillsDirectory, COMPANION_SKILL_NAME, 'SKILL.md');
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, bytes);
}

/**
 * Check that a release publishes every file the version manifest needs.
 *
 * @returns the missing asset names; empty when the release is complete
 */
async function missingReleaseAssets(
  release: Release,
  manifest: CompanionManifest,
): Promise<string[]> {
  const expected = [
    'manifest.json',
    'latest.json',
    'latest.txt',
    ...manifest.assets.flatMap((asset) => [asset.file, `${asset.file}.sha256`]),
    RELEASE_SKILL_ASSET,
    `${RELEASE_SKILL_ASSET}.sha256`,
  ];
  const missing: string[] = [];
  for (const name of new Set(expected)) {
    if (release.assets) {
      if (!release.assets.has(name)) missing.push(name);
      continue;
    }
    const url = `${release.base}/${name}`;
    let response = await request(url, `check ${name}`, 'HEAD');
    // Some mirrors or CDNs reject HEAD; fall back to a ranged-free GET.
    if (response.status === 405 || response.status === 501)
      response = await request(url, `check ${name}`);
    if (!response.ok) missing.push(`${name} (HTTP ${response.status})`);
  }
  return missing;
}

async function readManifest(
  release: Release,
): Promise<{ manifest: CompanionManifest; installerSignature: Uint8Array | undefined }> {
  const url = release.assets?.get('manifest.json')?.url ?? `${release.base}/manifest.json`;
  const bytes = await download(url, 'manifest.json');
  const signature = await optionalSignedFile(release, 'manifest.sig', 64);
  verifyInstallerManifest(bytes, signature);
  return {
    manifest: parseCompanionManifest(JSON.parse(Buffer.from(bytes).toString('utf8'))),
    installerSignature: signature,
  };
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      tag: { type: 'string' },
      base: { type: 'string' },
      repo: { type: 'string' },
      version: { type: 'string' },
      skills: { type: 'string' },
      output: { type: 'string' },
      check: { type: 'boolean' },
    },
    strict: true,
    allowPositionals: false,
  });

  const repository = values.repo ?? DEFAULT_REPOSITORY;
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repository))
    throw new Error(`--repo must look like owner/name; received ${JSON.stringify(repository)}`);
  const base = values.base?.replace(/\/+$/, '');
  let version: string;
  let tag: string;
  let release: Release;
  if (base) {
    if (values.tag !== undefined) {
      ({ tag, version } = parseTagOption(values.tag, values.version));
    } else {
      version = assertCompanionVersion(values.version ?? (await readCompanionVersionMarker()));
      tag = `${TAG_PREFIX}${version}`;
    }
    release = { tag, base };
  } else if (values.tag !== undefined) {
    ({ tag, version } = parseTagOption(values.tag, values.version));
    release = await loadRelease(repository, tag);
  } else if (values.version !== undefined) {
    version = assertCompanionVersion(values.version);
    tag = `${TAG_PREFIX}${version}`;
    try {
      release = await loadRelease(repository, tag);
    } catch (error: unknown) {
      if (!(error instanceof Error) || !error.message.includes('HTTP 404')) throw error;
      const legacyTag = `${LEGACY_TAG_PREFIX}${version}`;
      release = await loadRelease(repository, legacyTag);
      tag = legacyTag;
    }
  } else {
    const published = await loadLatestPublishedRelease(repository);
    release = published;
    tag = published.tag;
    version = published.version;
  }

  const { manifest, installerSignature } = await readManifest(release).catch((error: unknown) => {
    throw new Error(
      `cannot read manifest.json from release ${tag} (${error instanceof Error ? error.message : String(error)}). ` +
        'The release must contain the archives, manifest.json, latest.json and ' +
        `${RELEASE_SKILL_ASSET}.`,
    );
  });
  if (manifest.companionVersion !== version)
    throw new Error(
      `release ${tag} publishes ${manifest.companionVersion}, but the requested version is ${version}`,
    );

  const missing = await missingReleaseAssets(release, manifest);
  const [updateManifest, updateSignature] = await Promise.all([
    optionalSignedFile(release, 'update.json', 256 * 1024),
    optionalSignedFile(release, 'update.sig', 4096),
  ]);
  if (!!updateManifest !== !!updateSignature)
    throw new Error(`release ${tag} contains incomplete signed update metadata`);
  if (values.check) {
    if (missing.length > 0) {
      for (const name of missing) console.error(`fetch-companion-assets: missing ${name}`);
      console.error(
        `fetch-companion-assets: release ${tag} is incomplete (${missing.length} missing file(s))`,
      );
      process.exit(1);
    }
    console.log(
      `Companion ${version} is available as ${tag}: ${manifest.assets.length} archive(s) and ${manifest.skills.length} skill file.`,
    );
    return;
  }
  if (missing.length > 0)
    throw new Error(
      `release ${tag} is missing ${missing.join(', ')}; rebuild the release or pass --base with a complete mirror`,
    );

  const work = await mkdtemp(path.join(os.tmpdir(), 'cospace-companion-assets-'));
  try {
    const companionDirectory = path.join(work, 'companion');
    const skillsDirectory = values.skills
      ? path.resolve(root, values.skills)
      : path.join(work, 'skills');
    await extractRelease(release, manifest, companionDirectory);
    if (!values.skills) await stageSkill(release, manifest, skillsDirectory);
    const result = await buildCompanionAssets({
      input: companionDirectory,
      skills: skillsDirectory,
      version,
      output: path.resolve(root, values.output ?? 'apps/site/downloads/browser-companion'),
    });
    const output = path.resolve(root, values.output ?? 'apps/site/downloads/browser-companion');

    verifyInstallerManifest(
      await readFile(path.join(result.directory, 'manifest.json')),
      installerSignature,
    );
    if (installerSignature)
      await writeFile(path.join(result.directory, 'manifest.sig'), installerSignature);
    if (updateManifest && updateSignature) {
      const publicKeyHex = process.env.COSPACE_UPDATE_PUBLIC_KEY_HEX;
      const keyId = process.env.COSPACE_UPDATE_KEY_ID;
      if (!publicKeyHex || !keyId)
        throw new Error(
          'configure COSPACE_UPDATE_PUBLIC_KEY_HEX and COSPACE_UPDATE_KEY_ID to verify signed Companion updates',
        );
      await verifySignedUpdateMetadata({
        manifest: updateManifest,
        signature: updateSignature,
        publicKeyHex,
        keyId,
        release: result.manifest,
        directory: result.directory,
      });
      await writeFile(path.join(result.directory, 'update.json'), updateManifest);
      await writeFile(path.join(result.directory, 'update.sig'), updateSignature);
      // Expose discovery only after the immutable release and its signature pass verification.
      await writeFile(path.join(output, 'update.json'), updateManifest);
      await writeFile(path.join(output, 'update.sig'), updateSignature);
    } else {
      await rm(path.join(output, 'update.json'), { force: true });
      await rm(path.join(output, 'update.sig'), { force: true });
    }
    console.log(
      `Companion ${result.version} assets at ${path.relative(root, result.directory) || result.directory}`,
    );
    for (const asset of result.manifest.assets)
      console.log(`  ${asset.os}-${asset.arch} ${asset.file} ${asset.sha256.slice(0, 16)}`);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    console.error(
      `fetch-companion-assets: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
