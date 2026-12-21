/**
 * Verify a published Companion downloads tree before or after deployment.
 *
 * The Agent that installs the Companion trusts exactly three things: the
 * version manifest, the archive digests in it, and the skill digest. This
 * check recomputes all of them and refuses manifests that could point outside
 * the version directory or at another host. It runs against a local directory
 * (default) or a deployed HTTPS base so a Makers/GitHub Pages deployment is
 * checked with the same rules users rely on.
 *
 * Usage:
 *   node scripts/verify-companion-assets.mts [--dir <browser-companion dir>]
 *   node scripts/verify-companion-assets.mts --base https://example.com/co-space/downloads/browser-companion
 *   node scripts/verify-companion-assets.mts --version 0.3.4
 */
import { createPublicKey, verify } from 'node:crypto';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  archiveFileName,
  COMPANION_PLATFORMS,
  COMPANION_SKILL_NAME,
  COMPANION_SKILL_PATH,
  parseCompanionLatest,
  parseCompanionManifest,
  readCompanionArchiveBinary,
  sha256Sidecar,
  sha256Hex,
  type CompanionManifest,
} from './build-companion-assets.mts';

const root = path.resolve(import.meta.dirname, '..');

/** One place a downloads tree can be read from. */
interface DownloadsSource {
  /** Human-readable location used in messages. */
  readonly label: string;
  read(relativePath: string): Promise<Uint8Array>;
}

function isMissingFile(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT';
}

/** Include the underlying socket error so a failed download is actionable. */
function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  return error.cause instanceof Error ? `${error.message}: ${error.cause.message}` : error.message;
}

/** Resolve a manifest path and prove it stays inside the tree root. */
function resolveInside(base: string, relativePath: string): string {
  const target = path.resolve(base, ...relativePath.split('/'));
  if (target !== base && !target.startsWith(`${base}${path.sep}`))
    throw new Error(`${relativePath} escapes ${base}`);
  return target;
}

async function localSource(
  directory: string,
): Promise<DownloadsSource & { readOptional(relativePath: string): Promise<Buffer | undefined> }> {
  const base = await realpath(directory);
  const readOptional = async (relativePath: string): Promise<Buffer | undefined> => {
    const target = resolveInside(base, relativePath);
    try {
      if ((await realpath(target)) !== target)
        throw new Error(`${target} must not be a symbolic link`);
      const info = await stat(target);
      if (!info.isFile()) throw new Error(`${target} is not a regular file`);
      return await readFile(target);
    } catch (error: unknown) {
      if (isMissingFile(error)) return undefined;
      throw error;
    }
  };
  return {
    label: base,
    readOptional,
    async read(relativePath: string): Promise<Buffer> {
      const bytes = await readOptional(relativePath);
      if (bytes === undefined) throw new Error(`${resolveInside(base, relativePath)} is missing`);
      return bytes;
    },
  };
}

function httpSource(baseUrl: string): DownloadsSource {
  let base: URL;
  try {
    base = new URL(baseUrl.endsWith('/') ? baseUrl : `${baseUrl}/`);
  } catch {
    throw new Error(`--base is not a valid URL: ${JSON.stringify(baseUrl)}`);
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:')
    throw new Error(`--base must use http or https; received ${base.protocol}`);
  return {
    label: base.href,
    async read(relativePath: string): Promise<Uint8Array> {
      const url = new URL(relativePath, base);
      if (!url.href.startsWith(base.href))
        throw new Error(`${relativePath} resolves outside ${base.href}`);
      let response: Response;
      try {
        response = await fetch(url, {
          redirect: 'follow',
          signal: AbortSignal.timeout(30_000),
        });
      } catch (error) {
        throw new Error(
          `cannot reach ${url.href} (${describeError(error)}). ` +
            'Check the deployment URL, or verify a local tree with --dir.',
        );
      }
      if (!response.ok) throw new Error(`HTTP ${response.status} for ${url.href}`);
      return new Uint8Array(await response.arrayBuffer());
    },
  };
}

function describeBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

// Reviewed independently of the download mirror. Only this exact pre-signing
// manifest remains supported. Never trust key material supplied by a release.
const installerPublicKey = '4607ecccf277e2004bde387f4eb05d2e3ead70f1908fed987bef7a38e6505ded';
const legacyManifestDigest = '6e5c446558bc3f32b8ca68359fbd8e3f62ad728a495a3f6d94b1e61bb0408063';

export function verifyInstallerManifest(
  bytes: Uint8Array,
  signature: Uint8Array | undefined,
): void {
  if (!signature && sha256Hex(bytes) === legacyManifestDigest) return;
  if (!signature) throw new Error('manifest.sig is required for first installation');
  const trusted = process.env.COSPACE_UPDATE_PUBLIC_KEY_HEX ?? installerPublicKey;
  if (!/^[0-9a-f]{64}$/.test(trusted)) throw new Error('invalid installer public key');
  const key = createPublicKey({
    key: Buffer.from('302a300506032b6570032100' + trusted, 'hex'),
    format: 'der',
    type: 'spki',
  });
  if (signature.length !== 64 || !verify(null, bytes, key, signature))
    throw new Error('invalid installer signature');
}

interface VerifyOptions {
  /** Expected version, if the caller pins one. */
  version?: string;
  /** Production releases need every supported platform and the review skill. */
  requireAllPlatforms?: boolean;
  /** Optional CLI progress output. */
  report?: (message: string) => void;
}

interface VerifiedDownloads {
  version: string;
  manifest: CompanionManifest;
}

async function verifyDownloads(
  source: DownloadsSource,
  { version, requireAllPlatforms = false, report = () => {} }: VerifyOptions = {},
): Promise<VerifiedDownloads> {
  const issues: string[] = [];
  const check = async (label: string, task: () => Promise<void>): Promise<void> => {
    try {
      await task();
    } catch (error) {
      issues.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const latestBytes = await source.read('latest.json');
  const latest = parseCompanionLatest(JSON.parse(Buffer.from(latestBytes).toString('utf8')));
  if (version !== undefined && version !== latest.companionVersion)
    throw new Error(`latest.json advertises ${latest.companionVersion} instead of ${version}`);
  if (latest.manifest !== `${latest.companionVersion}/manifest.json`)
    throw new Error(`latest.json must point at ${latest.companionVersion}/manifest.json`);

  const manifestBytes = await source.read(latest.manifest);
  const manifest = parseCompanionManifest(JSON.parse(Buffer.from(manifestBytes).toString('utf8')));
  if (manifest.companionVersion !== latest.companionVersion)
    issues.push(
      `${latest.manifest}: declares ${manifest.companionVersion} but latest.json points at ${latest.companionVersion}`,
    );
  if (requireAllPlatforms) {
    for (const platform of COMPANION_PLATFORMS) {
      const file = archiveFileName(platform);
      if (!manifest.assets.some((asset) => asset.file === file))
        issues.push(`${latest.manifest}: does not list ${file}`);
    }
    if (
      !manifest.skills.some(
        (skill) => skill.name === COMPANION_SKILL_NAME && skill.path === COMPANION_SKILL_PATH,
      )
    )
      issues.push(`${latest.manifest}: does not list ${COMPANION_SKILL_PATH}`);
  }
  // Manifest paths are relative to the version directory, not the tree root.
  const versionDirectory = `${latest.companionVersion}/`;

  report(`Companion ${latest.companionVersion} at ${source.label}`);
  await check('latest.txt', async () => {
    const text = Buffer.from(await source.read('latest.txt')).toString('utf8');
    if (text !== `${latest.companionVersion}\n`)
      throw new Error(
        `must contain only ${latest.companionVersion} followed by a newline; found ${JSON.stringify(text)}`,
      );
  });
  report('platform        file                             size      sha256');
  for (const asset of manifest.assets) {
    await check(asset.file, async () => {
      const bytes = await source.read(`${versionDirectory}${asset.file}`);
      if (bytes.byteLength !== asset.size)
        throw new Error(`size is ${bytes.byteLength} bytes, manifest says ${asset.size}`);
      const digest = sha256Hex(bytes);
      if (digest !== asset.sha256)
        throw new Error(`sha256 is ${digest}, manifest says ${asset.sha256}`);
      const sidecar = Buffer.from(
        await source.read(`${versionDirectory}${asset.file}.sha256`),
      ).toString('utf8');
      const expectedSidecar = sha256Sidecar(asset.sha256, asset.file);
      if (sidecar !== expectedSidecar)
        throw new Error(
          `${asset.file}.sha256 must be ${JSON.stringify(expectedSidecar)}; found ${JSON.stringify(sidecar)}`,
        );
      // Proves the archive installs as `tar -xzf <file> -C <dir>` / unzip.
      readCompanionArchiveBinary(bytes, asset);
      report(
        `${`${asset.os}-${asset.arch}`.padEnd(15)} ${asset.file.padEnd(32)} ${describeBytes(asset.size).padEnd(9)} ${digest.slice(0, 16)}`,
      );
    });
  }
  for (const skill of manifest.skills) {
    await check(skill.path, async () => {
      const bytes = await source.read(`${versionDirectory}${skill.path}`);
      const digest = sha256Hex(bytes);
      if (digest !== skill.sha256)
        throw new Error(`sha256 is ${digest}, manifest says ${skill.sha256}`);
      const sidecar = Buffer.from(
        await source.read(`${versionDirectory}${skill.path}.sha256`),
      ).toString('utf8');
      const expectedSidecar = sha256Sidecar(skill.sha256, skill.path);
      if (sidecar !== expectedSidecar)
        throw new Error(
          `${skill.path}.sha256 must be ${JSON.stringify(expectedSidecar)}; found ${JSON.stringify(sidecar)}`,
        );
      report(`skill ${skill.name}: ${skill.path} sha256 ${digest.slice(0, 16)}`);
    });
  }

  if (issues.length > 0)
    throw new Error(
      `Companion downloads at ${source.label} are incomplete or invalid:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`,
    );
  verifyInstallerManifest(
    manifestBytes,
    sha256Hex(manifestBytes) === legacyManifestDigest
      ? undefined
      : await source.read(`${latest.companionVersion}/manifest.sig`),
  );
  return { version: latest.companionVersion, manifest };
}

/** Verify a deployed or mirrored Companion tree through read-only HTTP GETs. */
export async function verifyPublishedCompanionDownloads(
  baseUrl: string,
  options?: VerifyOptions,
): Promise<VerifiedDownloads> {
  return verifyDownloads(httpSource(baseUrl), options);
}

/** Verify the local installer files and any associated signed update metadata. */
export async function verifyLocalCompanionDownloads(
  directory: string,
  options?: VerifyOptions,
): Promise<VerifiedDownloads> {
  const source = await localSource(directory);
  const result = await verifyDownloads(source, options);
  const checkUpdateFile = async (name: string): Promise<boolean> => {
    const root = await source.readOptional(name);
    const versioned = await source.readOptional(`${result.version}/${name}`);
    if (Boolean(root) !== Boolean(versioned) || (root && versioned && !root.equals(versioned)))
      throw new Error(
        `${source.label}: ${name} and ${result.version}/${name} must both exist and match`,
      );
    if (root?.length === 0) throw new Error(`${source.label}: ${name} is empty`);
    return root !== undefined;
  };
  const [hasMetadata, hasSignature] = await Promise.all([
    checkUpdateFile('update.json'),
    checkUpdateFile('update.sig'),
  ]);
  if (hasMetadata !== hasSignature) {
    const missing = hasMetadata ? 'update.sig' : 'update.json';
    throw new Error(`${source.label}: ${missing} is missing for signed Companion updates`);
  }
  return result;
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      dir: { type: 'string' },
      base: { type: 'string' },
      version: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.dir !== undefined && values.base !== undefined)
    throw new Error('pass either --dir or --base, not both');
  const options = {
    ...(values.version === undefined ? {} : { version: values.version }),
    report: console.log,
  };
  const { manifest, version } = values.base
    ? await verifyDownloads(httpSource(values.base), options)
    : await verifyLocalCompanionDownloads(
        path.resolve(root, values.dir ?? 'apps/site/downloads/browser-companion'),
        options,
      );
  console.log(
    `Verified ${manifest.assets.length} asset(s) and ${manifest.skills.length} skill(s) for ${version}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (error) {
    console.error(
      `verify-companion-assets: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exit(1);
  }
}
