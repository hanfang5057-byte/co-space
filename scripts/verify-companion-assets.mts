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
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import {
  parseCompanionLatest,
  parseCompanionManifest,
  readCompanionArchiveBinary,
  sha256Sidecar,
  sha256Hex,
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

function localSource(directory: string): DownloadsSource {
  const base = path.resolve(directory);
  return {
    label: base,
    async read(relativePath: string): Promise<Uint8Array> {
      const target = resolveInside(base, relativePath);
      const info = await stat(target).catch((error: unknown) => {
        if (isMissingFile(error)) throw new Error(`${target} is missing`);
        throw error;
      });
      if (!info.isFile()) throw new Error(`${target} is not a regular file`);
      return readFile(target);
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
  const source = values.base
    ? httpSource(values.base)
    : localSource(path.resolve(root, values.dir ?? 'apps/site/downloads/browser-companion'));

  const issues: string[] = [];
  const check = async (label: string, task: () => Promise<void>): Promise<void> => {
    try {
      await task();
    } catch (error) {
      issues.push(`${label}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  let latestBytes: Uint8Array | undefined;
  await check('latest.json', async () => {
    latestBytes = await source.read('latest.json');
  });
  if (!latestBytes) {
    console.error(`verify-companion-assets: nothing to verify at ${source.label}`);
    for (const issue of issues) console.error(`verify-companion-assets: ${issue}`);
    process.exit(1);
  }

  const latest = parseCompanionLatest(JSON.parse(Buffer.from(latestBytes).toString('utf8')));
  if (values.version !== undefined && values.version !== latest.companionVersion)
    issues.push(
      `latest.json: advertises ${latest.companionVersion} instead of the expected ${values.version}`,
    );
  if (latest.manifest !== `${latest.companionVersion}/manifest.json`)
    issues.push(
      `latest.json: manifest must be ${latest.companionVersion}/manifest.json, found ${latest.manifest}`,
    );

  const manifestBytes = await source.read(latest.manifest).catch((error: unknown) => {
    issues.push(`${latest.manifest}: ${error instanceof Error ? error.message : String(error)}`);
    return undefined;
  });
  if (!manifestBytes) {
    for (const issue of issues) console.error(`verify-companion-assets: ${issue}`);
    process.exit(1);
  }
  const manifest = parseCompanionManifest(JSON.parse(Buffer.from(manifestBytes).toString('utf8')));
  if (manifest.companionVersion !== latest.companionVersion)
    issues.push(
      `${latest.manifest}: declares ${manifest.companionVersion} but latest.json points at ${latest.companionVersion}`,
    );
  // Manifest paths are relative to the version directory, not the tree root.
  const versionDirectory = `${latest.companionVersion}/`;

  console.log(`Companion ${latest.companionVersion} at ${source.label}`);
  await check('latest.txt', async () => {
    const text = Buffer.from(await source.read('latest.txt')).toString('utf8');
    if (text !== `${latest.companionVersion}\n`)
      throw new Error(
        `must contain only ${latest.companionVersion} followed by a newline; found ${JSON.stringify(text)}`,
      );
  });
  console.log('platform        file                             size      sha256');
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
      console.log(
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
      console.log(`skill ${skill.name}: ${skill.path} sha256 ${digest.slice(0, 16)}`);
    });
  }

  if (issues.length > 0) {
    for (const issue of issues) console.error(`verify-companion-assets: ${issue}`);
    console.error(
      `verify-companion-assets: ${issues.length} problem(s); the downloads tree at ${source.label} is not publishable`,
    );
    process.exit(1);
  }
  console.log(
    `Verified ${manifest.assets.length} asset(s) and ${manifest.skills.length} skill(s) for ${latest.companionVersion}`,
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
