#!/usr/bin/env node
/**
 * Product release tags, candidate manifests, and byte-level verification.
 *
 * A candidate is prepared from one exact main commit before any release tag
 * exists. The tag workflow verifies the stored manifest and every asset before
 * publishing those same bytes. This module contains only filesystem and pure
 * validation logic; GitHub publication remains in the workflows.
 */
import { createHash } from 'node:crypto';
import { readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const RELEASE_PRODUCTS = ['dsh', 'companion', 'extension'] as const;
export type ReleaseProduct = (typeof RELEASE_PRODUCTS)[number];

export interface ReleaseAsset {
  readonly name: string;
  readonly sha256: string;
  readonly bytes: number;
}

export interface ReleaseManifest {
  readonly schema: 1;
  readonly product: ReleaseProduct;
  readonly version: string;
  readonly tag: string;
  readonly commit: string;
  readonly runUrl: string;
  readonly assets: readonly ReleaseAsset[];
  readonly verification: readonly string[];
  readonly migrations: Readonly<Record<string, string | number>>;
}

export interface ParsedReleaseTag {
  readonly product: ReleaseProduct;
  readonly version: string;
}

const PRODUCT_PREFIXES: Readonly<Record<ReleaseProduct, string>> = {
  dsh: 'dsh-v',
  companion: 'companion-v',
  extension: 'extension-v',
};
const VERSION_PATTERN =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const ASSET_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const COMMIT_PATTERN = /^[0-9a-f]{40}$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;

export function assertProduct(value: unknown): ReleaseProduct {
  if (typeof value !== 'string' || !RELEASE_PRODUCTS.includes(value as ReleaseProduct))
    throw new Error(`Unknown release product ${JSON.stringify(value)}`);
  return value as ReleaseProduct;
}

export function assertVersion(value: unknown): string {
  if (typeof value !== 'string' || !VERSION_PATTERN.test(value))
    throw new Error(`Invalid release version ${JSON.stringify(value)}`);
  return value;
}

export function releaseTag(productValue: unknown, versionValue: unknown): string {
  const product = assertProduct(productValue);
  const version = assertVersion(versionValue);
  return `${PRODUCT_PREFIXES[product]}${version}`;
}

export function parseReleaseTag(tag: unknown): ParsedReleaseTag {
  if (typeof tag !== 'string') throw new Error('Release tag must be a string');
  const match = /^(dsh|companion|extension)-v(.+)$/.exec(tag);
  if (!match) throw new Error(`Unsupported release tag ${JSON.stringify(tag)}`);
  const product = assertProduct(match[1]);
  const version = assertVersion(match[2]);
  if (releaseTag(product, version) !== tag)
    throw new Error(`Release tag ${JSON.stringify(tag)} is not canonical`);
  return { product, version };
}

export function sha256File(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/**
 * Read the data-format milestones shipped by a product. The constants remain
 * owned by their storage modules; this extractor fails closed if their shape
 * changes instead of silently recording stale versions.
 */
export function releaseMigrations(
  root: string,
  product: ReleaseProduct,
): Readonly<Record<string, string | number>> {
  const read = (relative: string) => readFileSync(path.join(root, relative), 'utf8');
  if (product === 'dsh') {
    const source = read('packages/storage-sqlite/src/migrations/index.ts');
    const match = /const MIGRATION_ID = '([^']+)'/.exec(source);
    if (!match) throw new Error('Could not read the SQLite migration identifier');
    return { sqliteSchema: match[1]! };
  }
  if (product === 'extension') {
    const database = /const DB_VERSION = (\d+);/.exec(read('packages/storage-indexeddb/index.ts'));
    const backup = read('packages/storage-indexeddb/backup.ts');
    const backupDatabase = /export const BACKUP_DATABASE_VERSION = (\d+);/.exec(backup);
    const backupFormat = /export const BACKUP_FORMAT_VERSION = (\d+);/.exec(backup);
    if (!database || !backupDatabase || !backupFormat)
      throw new Error('Could not read the IndexedDB migration and backup versions');
    return {
      indexedDb: Number(database[1]),
      backupDatabase: Number(backupDatabase[1]),
      backupFormat: Number(backupFormat[1]),
    };
  }
  return {};
}

export function readAsset(file: string): ReleaseAsset {
  const name = path.basename(file);
  if (!ASSET_PATTERN.test(name))
    throw new Error(`Unsafe release asset name ${JSON.stringify(name)}`);
  const stat = statSync(file);
  if (!stat.isFile() || stat.size === 0)
    throw new Error(`Release asset must be a non-empty regular file: ${name}`);
  return { name, sha256: sha256File(file), bytes: stat.size };
}

export function createReleaseManifest(options: {
  readonly root: string;
  readonly product: ReleaseProduct;
  readonly version: string;
  readonly commit: string;
  readonly runUrl: string;
  readonly files: readonly string[];
  readonly verification: readonly string[];
}): ReleaseManifest {
  const { product, version, commit, runUrl, files, verification, root } = options;
  assertVersion(version);
  if (!COMMIT_PATTERN.test(commit)) throw new Error('Release commit must be a full lowercase SHA');
  if (!/^https:\/\/github\.com\//.test(runUrl)) throw new Error('Release run URL is invalid');
  if (!files.length) throw new Error('A release candidate needs at least one asset');
  if (verification.some((entry) => !entry.trim()))
    throw new Error('Verification entries cannot be empty');
  const assets = files.map(readAsset).sort((left, right) => left.name.localeCompare(right.name));
  if (new Set(assets.map((asset) => asset.name)).size !== assets.length)
    throw new Error('Release asset names must be unique');
  return {
    schema: 1,
    product,
    version,
    tag: releaseTag(product, version),
    commit,
    runUrl,
    assets,
    verification,
    migrations: releaseMigrations(root, product),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function parseReleaseManifest(value: unknown): ReleaseManifest {
  if (!isRecord(value) || value.schema !== 1) throw new Error('Unsupported release manifest');
  const product = assertProduct(value.product);
  const version = assertVersion(value.version);
  if (value.tag !== releaseTag(product, version)) throw new Error('Manifest tag does not match');
  if (typeof value.commit !== 'string' || !COMMIT_PATTERN.test(value.commit))
    throw new Error('Manifest commit is invalid');
  if (typeof value.runUrl !== 'string' || !/^https:\/\/github\.com\//.test(value.runUrl))
    throw new Error('Manifest run URL is invalid');
  if (!Array.isArray(value.assets) || !value.assets.length)
    throw new Error('Manifest assets are missing');
  const assets = value.assets.map((asset): ReleaseAsset => {
    if (
      !isRecord(asset) ||
      typeof asset.name !== 'string' ||
      !ASSET_PATTERN.test(asset.name) ||
      typeof asset.sha256 !== 'string' ||
      !SHA256_PATTERN.test(asset.sha256) ||
      !Number.isSafeInteger(asset.bytes) ||
      Number(asset.bytes) <= 0
    )
      throw new Error('Manifest contains an invalid asset');
    return { name: asset.name, sha256: asset.sha256, bytes: Number(asset.bytes) };
  });
  if (new Set(assets.map((asset) => asset.name)).size !== assets.length)
    throw new Error('Manifest asset names must be unique');
  if (
    !Array.isArray(value.verification) ||
    !value.verification.length ||
    value.verification.some((entry) => typeof entry !== 'string' || !entry.trim())
  )
    throw new Error('Manifest verification entries are invalid');
  if (!isRecord(value.migrations)) throw new Error('Manifest migrations are invalid');
  for (const entry of Object.values(value.migrations))
    if (typeof entry !== 'string' && typeof entry !== 'number')
      throw new Error('Manifest migration values must be strings or numbers');
  return {
    schema: 1,
    product,
    version,
    tag: value.tag,
    commit: value.commit,
    runUrl: value.runUrl,
    assets,
    verification: value.verification as string[],
    migrations: value.migrations as Record<string, string | number>,
  };
}

export function verifyReleaseAssets(
  manifest: ReleaseManifest,
  assetsDirectory: string,
  expected: Partial<Pick<ReleaseManifest, 'product' | 'version' | 'tag' | 'commit'>> = {},
): void {
  for (const key of ['product', 'version', 'tag', 'commit'] as const)
    if (expected[key] !== undefined && manifest[key] !== expected[key])
      throw new Error(`Manifest ${key} does not match ${String(expected[key])}`);
  for (const asset of manifest.assets) {
    const file = path.join(assetsDirectory, asset.name);
    const actual = readAsset(file);
    if (
      actual.sha256 !== asset.sha256 ||
      actual.bytes !== asset.bytes ||
      actual.name !== asset.name
    )
      throw new Error(`Release asset ${asset.name} does not match the candidate manifest`);
  }
}

function command(): void {
  const [name, ...args] = process.argv.slice(2);
  if (name === 'tag') {
    if (args.length !== 2) throw new Error('Usage: release-manifest.mts tag <product> <version>');
    process.stdout.write(`${releaseTag(args[0], args[1])}\n`);
    return;
  }
  if (name === 'parse-tag') {
    if (args.length !== 1) throw new Error('Usage: release-manifest.mts parse-tag <tag>');
    process.stdout.write(`${JSON.stringify(parseReleaseTag(args[0]))}\n`);
    return;
  }
  if (name === 'create') {
    const { values } = parseArgs({
      args,
      options: {
        product: { type: 'string' },
        version: { type: 'string' },
        commit: { type: 'string' },
        'run-url': { type: 'string' },
        output: { type: 'string' },
        asset: { type: 'string', multiple: true },
        check: { type: 'string', multiple: true },
      },
    });
    if (
      !values.product ||
      !values.version ||
      !values.commit ||
      !values['run-url'] ||
      !values.output
    )
      throw new Error('release-manifest create requires product, version, commit, run-url, output');
    const manifest = createReleaseManifest({
      root: path.resolve(import.meta.dirname, '..'),
      product: assertProduct(values.product),
      version: values.version,
      commit: values.commit,
      runUrl: values['run-url'],
      files: values.asset ?? [],
      verification: values.check ?? [],
    });
    writeFileSync(values.output, `${JSON.stringify(manifest, null, 2)}\n`);
    process.stdout.write(`${manifest.tag} candidate manifest written to ${values.output}\n`);
    return;
  }
  if (name === 'verify') {
    const { values } = parseArgs({
      args,
      options: {
        manifest: { type: 'string' },
        'assets-dir': { type: 'string' },
        product: { type: 'string' },
        version: { type: 'string' },
        tag: { type: 'string' },
        commit: { type: 'string' },
      },
    });
    if (!values.manifest || !values['assets-dir'])
      throw new Error('release-manifest verify requires manifest and assets-dir');
    const manifest = parseReleaseManifest(JSON.parse(readFileSync(values.manifest, 'utf8')));
    verifyReleaseAssets(manifest, values['assets-dir'], {
      ...(values.product ? { product: assertProduct(values.product) } : {}),
      ...(values.version ? { version: assertVersion(values.version) } : {}),
      ...(values.tag ? { tag: values.tag } : {}),
      ...(values.commit ? { commit: values.commit } : {}),
    });
    process.stdout.write(
      `Verified ${manifest.assets.length} assets for ${manifest.tag} at ${manifest.commit}\n`,
    );
    return;
  }
  throw new Error('Usage: release-manifest.mts <tag|parse-tag|create|verify> ...');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    command();
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
