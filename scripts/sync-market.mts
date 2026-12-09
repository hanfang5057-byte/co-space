import { access, copyFile, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import brand from '../packages/brand/metadata.json' with { type: 'json' };

interface MarketVersion {
  version: string;
  publishTimestamp: number;
  source: { type: 'npm' | 'git'; registry?: string };
  engines?: { dsh?: string };
}
type LocalizedText = string | Record<string, string>;
interface SortKeyDeclaration {
  title: LocalizedText;
  order: string;
}
interface MarketMetadata {
  category?: string;
  labels?: string[];
  keywords?: string[];
  sortKeys?: Record<string, SortKeyDeclaration | number>;
  [key: string]: unknown;
}
interface MarketPlugin {
  name: string;
  title?: LocalizedText;
  description?: LocalizedText;
  icon?: string;
  author?: string;
  homepage?: string;
  repository?: { url: string };
  metadata?: MarketMetadata;
  versions?: MarketVersion[];
}
interface MarketIndex {
  format: number;
  title?: LocalizedText;
  description?: LocalizedText;
  metadata?: { sortKeys?: Record<string, SortKeyDeclaration | number> };
  plugins?: MarketPlugin[];
}
interface PackageManifest {
  name: string;
  author?: string;
  homepage?: string;
  repository: { url: string };
}
interface RegistryManifest {
  versions?: Record<
    string,
    { deprecated?: unknown; dsh?: { bundle?: { patch?: unknown } }; engines?: { dsh?: string } }
  >;
  time?: Record<string, string>;
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

function parseRegistryManifest(value: unknown): RegistryManifest {
  if (!isRecord(value)) throw new TypeError('Invalid npm registry response');
  const versions: NonNullable<RegistryManifest['versions']> = {};
  if (value.versions !== undefined) {
    if (!isRecord(value.versions)) throw new TypeError('Invalid npm versions response');
    for (const [version, raw] of Object.entries(value.versions)) {
      if (!isRecord(raw)) throw new TypeError(`Invalid npm metadata for ${version}`);
      const entry: NonNullable<RegistryManifest['versions']>[string] = {};
      if ('deprecated' in raw) entry.deprecated = raw.deprecated;
      if (raw.dsh !== undefined) {
        if (!isRecord(raw.dsh)) throw new TypeError(`Invalid DSH metadata for ${version}`);
        const bundle = raw.dsh.bundle;
        if (bundle !== undefined && !isRecord(bundle))
          throw new TypeError(`Invalid DSH bundle metadata for ${version}`);
        entry.dsh = bundle ? { bundle: { patch: bundle.patch } } : {};
      }
      if (raw.engines !== undefined) {
        if (!isRecord(raw.engines)) throw new TypeError(`Invalid engine metadata for ${version}`);
        if (raw.engines.dsh !== undefined && typeof raw.engines.dsh !== 'string')
          throw new TypeError(`Invalid DSH engine range for ${version}`);
        entry.engines = typeof raw.engines.dsh === 'string' ? { dsh: raw.engines.dsh } : {};
      }
      versions[version] = entry;
    }
  }
  const time: Record<string, string> = {};
  if (value.time !== undefined) {
    if (!isRecord(value.time)) throw new TypeError('Invalid npm publish times');
    for (const [version, timestamp] of Object.entries(value.time)) {
      if (typeof timestamp !== 'string') throw new TypeError(`Invalid publish time for ${version}`);
      time[version] = timestamp;
    }
  }
  return { versions, time };
}

const root = path.resolve(import.meta.dirname, '..');
const indexPath = path.join(root, 'market/index.json');
const manifest = JSON.parse(
  await readFile(path.join(root, 'adapters/dsh/package.json'), 'utf8'),
) as PackageManifest;
const release = JSON.parse(await readFile(path.join(root, 'release/npm-version.json'), 'utf8')) as {
  version: string;
};
const indexUrl =
  process.env.SPACE_MARKET_INDEX_URL ??
  'https://raw.githubusercontent.com/hanfang5057-byte/co-space/main/market/index.json';
const registry = (process.env.SPACE_NPM_REGISTRY ?? 'https://registry.npmjs.org').replace(
  /\/+$/,
  '',
);
const repositoryUrl = manifest.repository.url.replace(/^git\+/, '').replace(/\.git$/, '');
const githubRepo = /github\.com[/:]([^/]+)\/([^/]+?)(?:\.git)?$/.exec(repositoryUrl);

const args = new Set(process.argv.slice(2));
const checkOnly = args.has('--check');
const offline = args.has('--offline') || checkOnly;
const requireCurrent = args.has('--require-current');

const semverPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

const existing = JSON.parse(await readFile(indexPath, 'utf8')) as MarketIndex;
const previous: MarketPlugin = existing.plugins?.find(
  (plugin: MarketPlugin) => plugin.name === manifest.name,
) ?? { name: manifest.name };

function fail(message: string): void {
  console.error(`sync-market: ${message}`);
  process.exitCode = 1;
}

async function fetchJson(url: string, timeoutMs = 15000): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { accept: 'application/json', 'user-agent': 'cospace-market-sync' },
    });
    if (!response.ok) throw new Error(`${response.status} ${response.statusText}`);
    const value: unknown = await response.json();
    return value;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchOptional(url: string): Promise<unknown | null> {
  try {
    return await fetchJson(url);
  } catch (error: unknown) {
    console.warn(
      `sync-market: skipped ${url}: ${error instanceof Error ? error.message : 'request failed'}`,
    );
    return null;
  }
}

function sortVersionEntries(left: MarketVersion, right: MarketVersion): number {
  if (left.publishTimestamp !== right.publishTimestamp)
    return left.publishTimestamp - right.publishTimestamp;
  return left.version.localeCompare(right.version, 'en', { numeric: true });
}

async function collectPublishedVersions() {
  const metadata = parseRegistryManifest(
    await fetchJson(`${registry}/${encodeURIComponent(manifest.name)}`),
  );
  const versions: MarketVersion[] = [];
  for (const [version, manifestVersion] of Object.entries(metadata.versions ?? {})) {
    if (!semverPattern.test(version)) continue;
    if (manifestVersion.deprecated) continue;
    if (!manifestVersion.dsh?.bundle?.patch) continue;
    const publishedAt = Date.parse(metadata.time?.[version] ?? '');
    if (!Number.isFinite(publishedAt)) continue;
    versions.push({
      version,
      publishTimestamp: Math.floor(publishedAt / 1000),
      source: { type: 'npm' as const },
      ...(manifestVersion.engines?.dsh ? { engines: { dsh: manifestVersion.engines.dsh } } : {}),
    });
  }
  versions.sort(sortVersionEntries);
  if (versions.length === 0) throw new Error('npm returned no installable versions');
  return { versions, metadata };
}

async function collectMetrics() {
  const metrics: Record<string, number> = {};
  const downloads = await fetchOptional(
    `https://api.npmjs.org/downloads/point/last-week/${encodeURIComponent(manifest.name)}`,
  );
  if (
    isRecord(downloads) &&
    typeof downloads.downloads === 'number' &&
    Number.isFinite(downloads.downloads)
  )
    metrics.npm_weekly_downloads = downloads.downloads;
  if (githubRepo) {
    const stars = await fetchOptional(
      `https://api.github.com/repos/${githubRepo[1]}/${githubRepo[2]}`,
    );
    if (
      isRecord(stars) &&
      typeof stars.stargazers_count === 'number' &&
      Number.isFinite(stars.stargazers_count)
    )
      metrics.github_stars = stars.stargazers_count;
  }
  if (!Number.isFinite(metrics.github_stars)) metrics.github_stars = 0;
  return metrics;
}

const sortKeyDeclarations = {
  npm_weekly_downloads: {
    title: { en: 'Weekly downloads', zh: '周下载量' },
    order: 'desc',
  },
  github_stars: {
    title: { en: 'GitHub stars', zh: 'GitHub 星标' },
    order: 'desc',
  },
};

async function buildIndex(): Promise<MarketIndex> {
  let versions: MarketVersion[];
  let metrics: Record<string, number>;
  if (offline) {
    versions = previous.versions ?? [];
    const previousSortKeys = previous.metadata?.sortKeys ?? {};
    metrics = {
      ...(typeof previousSortKeys.npm_weekly_downloads === 'number' &&
      Number.isFinite(previousSortKeys.npm_weekly_downloads)
        ? { npm_weekly_downloads: previousSortKeys.npm_weekly_downloads }
        : {}),
      ...(typeof previousSortKeys.github_stars === 'number' &&
      Number.isFinite(previousSortKeys.github_stars)
        ? { github_stars: previousSortKeys.github_stars }
        : {}),
    };
    if (versions.length === 0)
      throw new Error('no versions in the existing index; run without --offline');
  } else {
    const published = await collectPublishedVersions();
    versions = published.versions;
    metrics = await collectMetrics();
  }

  const pluginMetadata: MarketMetadata = {
    ...(previous.metadata ?? {}),
    category: previous.metadata?.category ?? 'documents',
    labels: previous.metadata?.labels ?? ['review', 'comments'],
    keywords: previous.metadata?.keywords ?? [
      'documents',
      'review',
      'suggestions',
      'comments',
      'markdown',
    ],
  };
  if (Object.keys(metrics).length > 0) {
    pluginMetadata.sortKeys = { ...(previous.metadata?.sortKeys ?? {}), ...metrics };
  }

  return {
    format: 1,
    title: existing.title ?? brand.name,
    description: existing.description ?? brand.description,
    metadata: {
      ...(existing.metadata ?? {}),
      sortKeys: { ...(existing.metadata?.sortKeys ?? {}), ...sortKeyDeclarations },
    },
    plugins: [
      {
        name: manifest.name,
        title: brand.name,
        description: brand.description,
        icon: 'icons/cospace.svg',
        author: manifest.author,
        homepage: manifest.homepage,
        repository: { url: repositoryUrl },
        metadata: pluginMetadata,
        versions,
      },
      ...(existing.plugins ?? []).filter((plugin) => plugin.name !== manifest.name),
    ],
  };
}

function validateIndex(index: MarketIndex): string[] {
  const problems: string[] = [];
  const check = (condition: unknown, message: string) => {
    if (!condition) problems.push(message);
  };
  check(index.format === 1, 'format must be 1');
  check(
    index.title !== undefined &&
      typeof index.title === 'object' &&
      typeof index.title.en === 'string' &&
      index.title.en.length > 0,
    'title.en is required',
  );
  check(Array.isArray(index.plugins) && index.plugins.length > 0, 'plugins must not be empty');
  const names = new Set();
  for (const plugin of index.plugins ?? []) {
    check(typeof plugin.name === 'string' && plugin.name.length > 0, 'plugin name is required');
    check(!names.has(plugin.name), `duplicate plugin ${plugin.name}`);
    names.add(plugin.name);
    check(typeof plugin.icon === 'string', `${plugin.name}: icon is required`);
    const declared = new Set(Object.keys(index.metadata?.sortKeys ?? {}));
    const pluginSortKeys = plugin.metadata?.sortKeys ?? {};
    for (const key of Object.keys(pluginSortKeys)) {
      check(declared.has(key), `${plugin.name}: sort key ${key} is not declared`);
      check(
        typeof pluginSortKeys[key] === 'number' && Number.isFinite(pluginSortKeys[key]),
        `${plugin.name}: sort key ${key} must be a finite number`,
      );
    }
    check(
      Array.isArray(plugin.versions) && plugin.versions.length > 0,
      `${plugin.name}: versions must not be empty`,
    );
    const seen = new Set();
    for (const version of plugin.versions ?? []) {
      check(
        semverPattern.test(version.version),
        `${plugin.name}: invalid version ${version.version}`,
      );
      check(!seen.has(version.version), `${plugin.name}: duplicate version ${version.version}`);
      seen.add(version.version);
      check(
        Number.isInteger(version.publishTimestamp) && version.publishTimestamp > 0,
        `${plugin.name}@${version.version}: invalid publishTimestamp`,
      );
      check(
        version.source?.type === 'npm' || version.source?.type === 'git',
        `${plugin.name}@${version.version}: invalid source`,
      );
      if (version.source?.type === 'npm' && version.source.registry !== undefined) {
        check(
          /^https?:\/\//.test(version.source.registry),
          `${plugin.name}@${version.version}: registry must be an http(s) URL`,
        );
      }
      if (version.engines !== undefined)
        check(
          typeof version.engines?.dsh === 'string',
          `${plugin.name}@${version.version}: engines.dsh must be a string`,
        );
    }
  }
  return problems;
}

async function officialProblems(index: MarketIndex): Promise<string[]> {
  const installDir = process.env.DSH_INSTALL_DIR;
  if (!installDir) return [];
  try {
    const require = createRequire(path.join(installDir, 'package.json'));
    const entry = require.resolve('@deepseek-ai/dsh-plugin-market-index');
    const { parseMarketIndex } = await import(pathToFileURL(entry).href);
    parseMarketIndex(index, indexUrl);
    return [];
  } catch (error: unknown) {
    const fields =
      error !== null && typeof error === 'object'
        ? (error as { code?: unknown; path?: unknown; reason?: unknown; message?: unknown })
        : {};
    if (fields.code === 'MODULE_NOT_FOUND') return [];
    return [
      `official validator: ${fields.path ?? ''} ${fields.reason ?? fields.message ?? 'validation failed'}`.trim(),
    ];
  }
}

try {
  const index = await buildIndex();
  const problems = validateIndex(index);
  problems.push(...(await officialProblems(index)));

  const currentPlugin = index.plugins?.find((plugin) => plugin.name === manifest.name);
  if (currentPlugin?.icon) {
    const iconPath = path.join(root, 'market', currentPlugin.icon);
    await access(iconPath).catch(() =>
      problems.push(`missing icon file ${path.relative(root, iconPath)}`),
    );
  }

  if (requireCurrent) {
    const listed = index.plugins?.find((plugin) => plugin.name === manifest.name)?.versions ?? [];
    if (!listed.some((version) => version.version === release.version)) {
      problems.push(`market index does not list the current release ${release.version}`);
    }
  }

  if (problems.length > 0) {
    for (const problem of problems) fail(problem);
  } else if (checkOnly) {
    const versions =
      index.plugins?.find((plugin) => plugin.name === manifest.name)?.versions?.length ?? 0;
    console.log(`Market index is valid: ${manifest.name}, ${versions} versions, index ${indexUrl}`);
  } else {
    await writeFile(indexPath, `${JSON.stringify(index, null, 2)}\n`);
    await copyFile(path.join(root, brand.icon), path.join(root, 'market/icons/cospace.svg'));
    const versions =
      index.plugins?.find((plugin) => plugin.name === manifest.name)?.versions?.length ?? 0;
    console.log(
      `Market index synced: ${manifest.name}, ${versions} versions, ${offline ? 'offline' : 'npm registry'}`,
    );
  }
} catch (error) {
  fail(error instanceof Error ? error.message : 'unexpected failure');
}
