/** Verify built or published site pages, installers, versions and downloads. */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import type { CompanionManifest } from './build-companion-assets.mts';
import { sha256Hex } from './build-companion-assets.mts';
import { npmLatest, validateStableSite } from './site-install-policy.mts';
import {
  verifyLocalCompanionDownloads,
  verifyPublishedCompanionDownloads,
} from './verify-companion-assets.mts';

const root = path.resolve(import.meta.dirname, '..');
const STABLE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const COMMIT = /^[a-f0-9]{40}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const RELEASE_RECORD = 'site-release.json';

type SiteFileReader = (relativePath: string) => Promise<Uint8Array>;

export interface SiteReleaseRecord {
  readonly schemaVersion: 1;
  readonly sourceCommit: string;
  readonly siteBaseUrl: string;
  readonly dshVersion: string;
  readonly extension: {
    readonly version: string;
    readonly file: string;
    readonly sha256: string;
    readonly size: number;
  } | null;
  readonly companion: {
    readonly version: string;
    readonly manifestUrl: string;
    readonly manifestSha256: string;
    readonly latestJsonSha256: string;
    readonly latestTxt: string;
  } | null;
  readonly installers: Readonly<Record<string, string>>;
  readonly pages: Readonly<Record<string, string>>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function expectString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0)
    throw new Error(`${label} must be a non-empty string`);
  return value;
}

function expectSha(value: unknown, label: string): string {
  const text = expectString(value, label);
  if (!SHA256.test(text)) throw new Error(`${label} must be a lowercase SHA-256 digest`);
  return text;
}

function expectStable(value: unknown, label: string): string {
  const text = expectString(value, label);
  if (!STABLE.test(text)) throw new Error(`${label} must be a stable version`);
  return text;
}

function expectHttpUrl(value: unknown, label: string): string {
  const text = expectString(value, label);
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`${label} must be a valid URL`);
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:')
    throw new Error(`${label} must use http or https`);
  return url.href;
}

/** Validate a bound release record without trusting any field in it. */
export function parseSiteReleaseRecord(value: unknown): SiteReleaseRecord {
  if (!isRecord(value) || value.schemaVersion !== 1)
    throw new Error(`${RELEASE_RECORD}: unsupported schema`);
  const sourceCommit = expectString(value.sourceCommit, `${RELEASE_RECORD}.sourceCommit`);
  if (!COMMIT.test(sourceCommit))
    throw new Error(`${RELEASE_RECORD}.sourceCommit must be a full lowercase commit SHA`);
  const siteBaseUrl = expectHttpUrl(value.siteBaseUrl, `${RELEASE_RECORD}.siteBaseUrl`);
  const dshVersion = expectStable(value.dshVersion, `${RELEASE_RECORD}.dshVersion`);
  let extension: SiteReleaseRecord['extension'] = null;
  if (value.extension !== null) {
    if (!isRecord(value.extension)) throw new Error(`${RELEASE_RECORD}.extension is invalid`);
    const version = expectStable(value.extension.version, `${RELEASE_RECORD}.extension.version`);
    const file = expectString(value.extension.file, `${RELEASE_RECORD}.extension.file`);
    if (!file.endsWith('.zip') || file.includes('/') || file.includes('\\'))
      throw new Error(`${RELEASE_RECORD}.extension.file must be a ZIP basename`);
    const size = value.extension.size;
    if (!Number.isSafeInteger(size) || Number(size) <= 0)
      throw new Error(`${RELEASE_RECORD}.extension.size must be positive`);
    extension = {
      version,
      file,
      sha256: expectSha(value.extension.sha256, `${RELEASE_RECORD}.extension.sha256`),
      size: Number(size),
    };
  }
  let companion: SiteReleaseRecord['companion'] = null;
  if (value.companion !== null) {
    if (!isRecord(value.companion)) throw new Error(`${RELEASE_RECORD}.companion is invalid`);
    const version = expectStable(value.companion.version, `${RELEASE_RECORD}.companion.version`);
    const manifestUrl = expectHttpUrl(
      value.companion.manifestUrl,
      `${RELEASE_RECORD}.companion.manifestUrl`,
    );
    if (
      !new URL(manifestUrl).pathname.endsWith(
        `/downloads/browser-companion/${version}/manifest.json`,
      )
    )
      throw new Error(`${RELEASE_RECORD}.companion.manifestUrl must point at version ${version}`);
    const latestTxt = expectString(
      value.companion.latestTxt,
      `${RELEASE_RECORD}.companion.latestTxt`,
    );
    if (latestTxt !== version)
      throw new Error(`${RELEASE_RECORD}.companion.latestTxt must equal ${version}`);
    companion = {
      version,
      manifestUrl,
      manifestSha256: expectSha(
        value.companion.manifestSha256,
        `${RELEASE_RECORD}.companion.manifestSha256`,
      ),
      latestJsonSha256: expectSha(
        value.companion.latestJsonSha256,
        `${RELEASE_RECORD}.companion.latestJsonSha256`,
      ),
      latestTxt,
    };
  }
  if (!isRecord(value.installers)) throw new Error(`${RELEASE_RECORD}.installers is invalid`);
  const installers: Record<string, string> = {};
  for (const name of ['install/install.sh', 'install/install.ps1']) {
    installers[name] = expectSha(value.installers[name], `${RELEASE_RECORD}.installers.${name}`);
  }
  if (Object.keys(value.installers).length !== Object.keys(installers).length)
    throw new Error(`${RELEASE_RECORD}.installers lists unexpected files`);
  if (!isRecord(value.pages)) throw new Error(`${RELEASE_RECORD}.pages is invalid`);
  const pages: Record<string, string> = {};
  for (const name of ['index.html', 'en/index.html']) {
    pages[name] = expectSha(value.pages[name], `${RELEASE_RECORD}.pages.${name}`);
  }
  if (Object.keys(value.pages).length !== Object.keys(pages).length)
    throw new Error(`${RELEASE_RECORD}.pages lists unexpected files`);
  return {
    schemaVersion: 1,
    sourceCommit,
    siteBaseUrl,
    dshVersion,
    extension,
    companion,
    installers,
    pages,
  };
}

function decodePathname(url: URL): string {
  return decodeURIComponent(url.pathname).replace(/^\/+/u, '');
}

async function localSiteReader(outputDirectory: string): Promise<SiteFileReader> {
  const rootDirectory = path.resolve(outputDirectory);
  const resolvedRoot = rootDirectory + path.sep;
  return async (relativePath: string): Promise<Uint8Array> => {
    const target = path.resolve(rootDirectory, ...relativePath.split('/'));
    if (!target.startsWith(resolvedRoot))
      throw new Error(`Site download escapes the output: /${relativePath}`);
    const info = await stat(target).catch(() => null);
    if (!info?.isFile() || info.size === 0)
      throw new Error(`Site download asset is missing or empty: /${relativePath}`);
    return readFile(target);
  };
}

function normalizeBaseUrl(value: string): URL {
  let base: URL;
  try {
    base = new URL(value.endsWith('/') ? value : `${value}/`);
  } catch {
    throw new Error(`--base is not a valid URL: ${JSON.stringify(value)}`);
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:')
    throw new Error(`--base must use http or https; received ${base.protocol}`);
  return base;
}

function remoteSiteReader(base: URL): SiteFileReader {
  return async (relativePath: string): Promise<Uint8Array> => {
    const target = new URL(relativePath.replace(/^\/+/u, ''), base);
    if (target.origin !== base.origin || !target.href.startsWith(base.href))
      throw new Error(`Site URL resolves outside ${base.href}: ${relativePath}`);
    let response: Response;
    try {
      response = await fetch(target, {
        redirect: 'follow',
        headers: { accept: '*/*', 'cache-control': 'no-cache' },
        signal: AbortSignal.timeout(30_000),
      });
    } catch (error) {
      throw new Error(
        `cannot reach ${target.href} (${error instanceof Error ? error.message : String(error)})`,
      );
    }
    if (!response.ok) throw new Error(`HTTP ${response.status} for ${target.href}`);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length === 0)
      throw new Error(`Site download asset is missing or empty: /${relativePath}`);
    return bytes;
  };
}

export interface VerifiedSiteDownloads {
  readonly manifestUrl?: string;
  readonly files: readonly string[];
}

interface VerifiedSiteDownloadsWithPresence extends VerifiedSiteDownloads {
  readonly extensionAdvertised: boolean;
  readonly companionAdvertised: boolean;
}

async function verifySiteDownloadsWith(
  html: string,
  read: SiteFileReader,
): Promise<VerifiedSiteDownloadsWithPresence> {
  const anchors = [...html.matchAll(/<a\b[^>]*\bdownload(?:="")?[^>]*>/gu)].map(
    (match) => match[0],
  );
  const hrefs = anchors
    .map((tag) => /\bhref="([^"]+)"/u.exec(tag)?.[1])
    .filter((href): href is string => typeof href === 'string');
  const instruction = /<pre>([\s\S]*?)<\/pre>/u.exec(html)?.[1] ?? '';
  const manifestUrl = /https?:\/\/[^\s<"']+\/manifest\.json/u.exec(instruction)?.[0];
  const companionDownload = hrefs.some((href) => {
    try {
      return new URL(href).pathname.startsWith('/downloads/browser-companion/');
    } catch {
      return false;
    }
  });
  const extensionAdvertised = hrefs.some((href) => {
    try {
      return new URL(href).pathname.startsWith('/downloads/browser-extension/');
    } catch {
      return false;
    }
  });
  const companionAdvertised = Boolean(manifestUrl || companionDownload);
  if (!manifestUrl && (instruction || companionDownload))
    throw new Error('Built page advertises downloads without a version manifest');
  if (!manifestUrl && hrefs.length === 0)
    return { files: [], extensionAdvertised, companionAdvertised };
  const manifest = manifestUrl ? new URL(manifestUrl) : undefined;
  if (manifest && manifest.protocol !== 'https:' && manifest.protocol !== 'http:')
    throw new Error('Site manifest URL must use http or https');
  const canonicalHref = /<link\b(?=[^>]*\brel="canonical")[^>]*\bhref="([^"]+)"/u.exec(html)?.[1];
  const origin = manifest?.origin ?? (canonicalHref ? new URL(canonicalHref).origin : undefined);
  if (!origin) throw new Error('Built page advertises downloads without a site origin');
  const files = new Set<string>();
  for (const href of hrefs) {
    let url: URL;
    try {
      url = new URL(href);
    } catch {
      throw new Error(`Site download link is invalid: ${href}`);
    }
    if (url.origin !== origin)
      throw new Error(`Site download link uses an unexpected origin: ${url.origin}`);
    if (!url.pathname.startsWith('/downloads/'))
      throw new Error(`Site download link must point under /downloads/: ${url.pathname}`);
    const relative = decodePathname(url);
    await read(relative);
    files.add(relative);
  }
  if (manifest) {
    const manifestRelative = decodePathname(manifest);
    const manifestData = JSON.parse(Buffer.from(await read(manifestRelative)).toString('utf8')) as {
      assets?: Array<{ os?: unknown; arch?: unknown; file?: unknown }>;
    };
    if (!Array.isArray(manifestData.assets) || manifestData.assets.length === 0)
      throw new Error('Site manifest must list downloadable assets');
    for (const asset of manifestData.assets) {
      if (
        typeof asset.os !== 'string' ||
        typeof asset.arch !== 'string' ||
        typeof asset.file !== 'string' ||
        !asset.file
      )
        throw new Error('Site manifest contains an invalid asset');
      const assetUrl = new URL(asset.file, manifest);
      if (!files.has(decodePathname(assetUrl)))
        throw new Error(`Built page does not link manifest asset: ${asset.file}`);
      const platform =
        ({ darwin: 'macOS', linux: 'Linux', windows: 'Windows' } as Record<string, string>)[
          asset.os
        ] ?? asset.os;
      if (!instruction.includes(`- ${platform} ${asset.arch}: ${asset.file}`))
        throw new Error(`Agent instruction does not match manifest asset: ${asset.file}`);
    }
  }
  return {
    ...(manifestUrl ? { manifestUrl } : {}),
    files: [...files].sort(),
    extensionAdvertised,
    companionAdvertised,
  };
}

/**
 * Verify that every download advertised by a built page exists under its
 * output directory, shares the instruction's origin, and matches the manifest.
 */
export async function verifySiteDownloads(
  html: string,
  outputDirectory: string,
): Promise<VerifiedSiteDownloads> {
  const verified = await verifySiteDownloadsWith(html, await localSiteReader(outputDirectory));
  return {
    ...(verified.manifestUrl ? { manifestUrl: verified.manifestUrl } : {}),
    files: verified.files,
  };
}

function expectedInstallerPins(manifest: CompanionManifest, version: string): string[] {
  const skill = manifest.skills.find(
    (entry) => entry.name === 'cospace-review' && entry.path === 'skills/cospace-review/SKILL.md',
  );
  if (!skill) throw new Error('Companion manifest does not list the installer skill');
  return manifest.assets
    .map((asset) => `${version}|${asset.file}|${asset.sha256}|${skill.sha256}`)
    .sort();
}

export function verifyInstallerPins(
  scripts: Readonly<Record<string, string>>,
  manifest: CompanionManifest,
  version: string,
): void {
  const expected = expectedInstallerPins(manifest, version);
  for (const [name, text] of Object.entries(scripts)) {
    const actual = [
      ...new Set(
        [
          ...text.matchAll(
            /\b(\d+\.\d+\.\d+\|cospace-companion-[A-Za-z0-9._-]+\|[a-f0-9]{64}\|[a-f0-9]{64})\b/gu,
          ),
        ].map((match) => match[1]!),
      ),
    ].sort();
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      const missing = expected.filter((pin) => !actual.includes(pin));
      const extra = actual.filter((pin) => !expected.includes(pin));
      throw new Error(
        `${name} pins do not match the verified Companion ${version} manifest` +
          (missing.length ? `; missing ${missing.join(', ')}` : '') +
          (extra.length ? `; stale/unexpected ${extra.join(', ')}` : ''),
      );
    }
  }
}

function digestText(bytes: Uint8Array): string {
  return sha256Hex(bytes);
}

async function verifySiteCore(
  htmlZh: string,
  htmlEn: string,
  read: SiteFileReader,
  options: {
    readonly waitForRegistry: boolean;
    readonly strictComponents: boolean;
    readonly verifyCompanion: (version: string) => Promise<{ manifest: CompanionManifest }>;
    readonly report: (message: string) => void;
  },
) {
  const zhVersion = validateStableSite(htmlZh);
  const enVersion = validateStableSite(htmlEn);
  if (zhVersion !== enVersion)
    throw new Error(`Published pages disagree on the DSH pin: ${zhVersion}, ${enVersion}`);
  const downloads = [
    await verifySiteDownloadsWith(htmlZh, read),
    await verifySiteDownloadsWith(htmlEn, read),
  ];

  const record = parseSiteReleaseRecord(
    JSON.parse(Buffer.from(await read(RELEASE_RECORD)).toString('utf8')),
  );
  if (record.dshVersion !== zhVersion)
    throw new Error(`${RELEASE_RECORD} pins DSH ${record.dshVersion} but pages pin ${zhVersion}`);
  if (options.strictComponents) {
    for (const [label, component, advertised] of [
      ['zh', 'companion', downloads[0]!.companionAdvertised],
      ['zh', 'extension', downloads[0]!.extensionAdvertised],
      ['en', 'companion', downloads[1]!.companionAdvertised],
      ['en', 'extension', downloads[1]!.extensionAdvertised],
    ] as const) {
      const recorded = record[component] !== null;
      if (recorded === advertised) continue;
      throw new Error(
        recorded
          ? `${RELEASE_RECORD}.${component} records a release component but the ${label} page does not advertise its download`
          : `${RELEASE_RECORD}.${component} is null but the ${label} page advertises a ${component} download`,
      );
    }
  }

  const pageFiles: Record<string, Uint8Array> = {
    'index.html': Buffer.from(htmlZh),
    'en/index.html': Buffer.from(htmlEn),
  };
  for (const [name, expected] of Object.entries(record.pages)) {
    const actual = digestText(pageFiles[name] ?? (await read(name)));
    if (actual !== expected)
      throw new Error(
        `${RELEASE_RECORD}.pages.${name} digest ${expected} does not match served ${name} (${actual})`,
      );
  }

  const scripts: Record<string, string> = {};
  for (const [name, expected] of Object.entries(record.installers)) {
    const bytes = await read(name);
    const actual = digestText(bytes);
    if (actual !== expected)
      throw new Error(
        `${RELEASE_RECORD}.installers.${name} digest ${expected} does not match served ${name} (${actual})`,
      );
    scripts[name] = Buffer.from(bytes).toString('utf8');
  }

  if (record.extension) {
    const extensionPath = `downloads/browser-extension/${record.extension.file}`;
    const bytes = await read(extensionPath);
    if (bytes.byteLength !== record.extension.size)
      throw new Error(
        `${extensionPath} size ${bytes.byteLength} does not match ${RELEASE_RECORD} (${record.extension.size})`,
      );
    const actual = digestText(bytes);
    if (actual !== record.extension.sha256)
      throw new Error(
        `${extensionPath} digest ${actual} does not match ${RELEASE_RECORD} (${record.extension.sha256})`,
      );
  }

  if (record.companion) {
    const version = record.companion.version;
    let manifest: CompanionManifest;
    try {
      ({ manifest } = await options.verifyCompanion(version));
    } catch (error) {
      throw new Error(
        `Companion ${version} verification failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const root = `downloads/browser-companion`;
    const manifestBytes = await read(`${root}/${version}/manifest.json`);
    if (digestText(manifestBytes) !== record.companion.manifestSha256)
      throw new Error(
        `${RELEASE_RECORD}.companion.manifestSha256 does not match served ${root}/${version}/manifest.json`,
      );
    const latestJson = await read(`${root}/latest.json`);
    if (digestText(latestJson) !== record.companion.latestJsonSha256)
      throw new Error(
        `${RELEASE_RECORD}.companion.latestJsonSha256 does not match served ${root}/latest.json`,
      );
    const latestTxt = Buffer.from(await read(`${root}/latest.txt`))
      .toString('utf8')
      .trim();
    if (latestTxt !== record.companion.latestTxt)
      throw new Error(
        `${root}/latest.txt serves ${JSON.stringify(latestTxt)}, ${RELEASE_RECORD} records ${JSON.stringify(record.companion.latestTxt)}`,
      );
    verifyInstallerPins(scripts, manifest, version);
  }

  if (options.waitForRegistry) {
    const latestDsh = npmLatest('dsh-plugin-space');
    if (zhVersion !== latestDsh)
      throw new Error(
        `Pages DSH pin ${zhVersion} differs from latest ${latestDsh}; rebuild before deploying.`,
      );
  }
  options.report(
    `Verified site source ${record.sourceCommit}: DSH ${zhVersion}, Companion ${
      record.companion?.version ?? 'none'
    }, extension ${record.extension?.version ?? 'none'}, installers ${
      Object.keys(scripts).length
    }.`,
  );
  return { record, dshVersion: zhVersion };
}

export async function verifyBuiltSite(
  outputDirectory: string,
  options: { readonly waitForRegistry?: boolean; readonly report?: (message: string) => void } = {},
) {
  const read = await localSiteReader(outputDirectory);
  const htmlZh = Buffer.from(await read('index.html')).toString('utf8');
  const htmlEn = Buffer.from(await read('en/index.html')).toString('utf8');
  return verifySiteCore(htmlZh, htmlEn, read, {
    waitForRegistry: options.waitForRegistry === true,
    strictComponents: false,
    verifyCompanion: (version) =>
      verifyLocalCompanionDownloads(path.join(outputDirectory, 'downloads/browser-companion'), {
        version,
        requireAllPlatforms: true,
      }),
    report: options.report ?? (() => {}),
  });
}

export async function verifyPublishedSite(
  baseUrl: string,
  options: { readonly waitForRegistry?: boolean; readonly report?: (message: string) => void } = {},
) {
  const base = normalizeBaseUrl(baseUrl);
  const read = remoteSiteReader(base);
  const htmlZh = Buffer.from(await read('')).toString('utf8');
  const htmlEn = Buffer.from(await read('en/')).toString('utf8');
  return verifySiteCore(htmlZh, htmlEn, read, {
    waitForRegistry: options.waitForRegistry === true,
    strictComponents: true,
    verifyCompanion: (version) =>
      verifyPublishedCompanionDownloads(new URL('downloads/browser-companion/', base).href, {
        version,
        requireAllPlatforms: true,
      }),
    report: options.report ?? (() => {}),
  });
}

interface RehearsalPlatform {
  readonly os: 'darwin' | 'linux' | 'windows';
  readonly arch: 'arm64' | 'x64';
  readonly archive: string;
  readonly binary: string;
}

function rehearsalPlatform(): RehearsalPlatform {
  const osName =
    process.platform === 'win32'
      ? 'windows'
      : process.platform === 'darwin'
        ? 'darwin'
        : process.platform === 'linux'
          ? 'linux'
          : null;
  const arch = process.arch === 'arm64' ? 'arm64' : process.arch === 'x64' ? 'x64' : null;
  if (!osName || !arch || (osName === 'windows' && arch !== 'x64'))
    throw new Error(
      `Site installer rehearsal is unsupported on ${process.platform}-${process.arch}`,
    );
  return {
    os: osName,
    arch,
    archive: `cospace-companion-${osName}-${arch}.${osName === 'windows' ? 'zip' : 'tar.gz'}`,
    binary: osName === 'windows' ? 'cospace-companion.exe' : 'cospace-companion',
  };
}

type RehearsalFault = 'none' | 'missing' | 'bad-digest' | 'version-mismatch';

/** Reject Windows rehearsal on a normal account because install.ps1 writes HKCU. */
export function assertDisposableWindowsRehearsal(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (platform !== 'win32') return;
  const hosted = env.GITHUB_ACTIONS === 'true' && env.RUNNER_ENVIRONMENT === 'github-hosted';
  const acknowledged = env.COSPACE_REHEARSAL_DISPOSABLE_WINDOWS === '1';
  if (!hosted && !acknowledged)
    throw new Error(
      'Windows site install rehearsal writes real HKCU browser registrations. Run it only on a disposable GitHub-hosted Windows runner or in a disposable Windows account with COSPACE_REHEARSAL_DISPOSABLE_WINDOWS=1.',
    );
}

async function rehearsalServer(
  siteDirectory: string,
  versions: { readonly expected: string; readonly wrong: string },
  platform: RehearsalPlatform,
) {
  let fault: RehearsalFault = 'none';
  const root = path.resolve(siteDirectory);
  const expectedArchive = `downloads/browser-companion/${versions.expected}/${platform.archive}`;
  const wrongPrefix = `downloads/browser-companion/${versions.wrong}/`;
  const expectedPrefix = `downloads/browser-companion/${versions.expected}/`;
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      let relative = decodeURIComponent(url.pathname).replace(/^\/+/u, '');
      if (fault === 'version-mismatch' && relative.startsWith(wrongPrefix))
        relative = expectedPrefix + relative.slice(wrongPrefix.length);
      if (fault === 'missing' && relative === expectedArchive) throw new Error('missing');
      const target = path.resolve(root, ...relative.split('/'));
      if (!target.startsWith(root + path.sep)) throw new Error('outside');
      let bytes = await readFile(target);
      if (fault === 'bad-digest' && relative === expectedArchive)
        bytes = Buffer.concat([bytes, Buffer.of(0)]);
      response.writeHead(200, { 'content-length': String(bytes.length) });
      response.end(bytes);
    } catch {
      response.writeHead(404);
      response.end('not found');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address !== 'object') throw new Error('Rehearsal server did not start');
  return {
    base: `http://127.0.0.1:${address.port}`,
    setFault(next: RehearsalFault) {
      fault = next;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

async function isolatedRehearsalHome(
  root: string,
  name: string,
  platform: RehearsalPlatform,
): Promise<{ readonly home: string; readonly env: NodeJS.ProcessEnv; readonly entry: string }> {
  const home = path.join(root, name, 'home');
  const temporary = path.join(root, name, 'tmp');
  const config = path.join(home, '.config');
  const data = path.join(home, '.local', 'share');
  const localAppData = path.join(home, 'AppData', 'Local');
  const appData = path.join(home, 'AppData', 'Roaming');
  for (const directory of [home, temporary, config, data, localAppData, appData])
    await mkdir(directory, { recursive: true });
  if (platform.os === 'darwin')
    await mkdir(path.join(home, 'Library', 'Application Support', 'Google', 'Chrome'), {
      recursive: true,
    });
  else if (platform.os === 'linux')
    await mkdir(path.join(config, 'google-chrome'), { recursive: true });
  else {
    const chrome = path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe');
    await mkdir(path.dirname(chrome), { recursive: true });
    await (await import('node:fs/promises')).writeFile(chrome, '');
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: localAppData,
    APPDATA: appData,
    XDG_CONFIG_HOME: config,
    XDG_DATA_HOME: data,
    XDG_RUNTIME_DIR: path.join(root, name, 'run'),
    TMPDIR: temporary,
    TEMP: temporary,
    TMP: temporary,
    COSPACE_SITE_BASE: '',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
  };
  const entry =
    platform.os === 'windows'
      ? path.join(localAppData, 'CoSpace', 'companion', 'bin', 'cospace-companion.exe')
      : platform.os === 'darwin'
        ? path.join(home, '.cospace-companion', 'bin', 'cospace-companion')
        : path.join(data, 'cospace-companion', 'bin', 'cospace-companion');
  return { home, env, entry };
}

interface RehearsalProcessResult {
  readonly status: number | null;
  readonly output: string;
}

function runRehearsalCommand(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  timeoutMs = 60_000,
): Promise<RehearsalProcessResult> {
  return new Promise((resolve) => {
    let output = '';
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined = undefined;
    const finish = (status: number | null) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve({ status, output });
    };
    const child = spawn(command, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish(null);
    }, timeoutMs);
    child.stdout?.on('data', (chunk: Buffer | string) => {
      output += String(chunk);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      output += String(chunk);
    });
    child.once('error', (error) => {
      output += error.message;
      finish(null);
    });
    child.once('close', (code, signal) => finish(code ?? (signal ? 1 : null)));
  });
}

async function runRehearsalInstaller(
  script: string,
  platform: RehearsalPlatform,
  env: NodeJS.ProcessEnv,
  options: { readonly version?: string; readonly uninstall?: boolean },
): Promise<RehearsalProcessResult> {
  const args =
    platform.os === 'windows'
      ? [
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          script,
          ...(options.uninstall
            ? ['-Uninstall']
            : ['-Version', options.version ?? '', '-ExtensionId', 'a'.repeat(32)]),
        ]
      : [
          script,
          ...(options.uninstall
            ? ['--uninstall']
            : ['--version', options.version ?? '', '--extension-id', 'a'.repeat(32)]),
        ];
  if (platform.os !== 'windows') return runRehearsalCommand('sh', args, env);
  const primary = await runRehearsalCommand('pwsh', args, env);
  if (!(primary.status === null && /ENOENT/iu.test(primary.output))) return primary;
  const fallbackEnv = { ...env };
  delete fallbackEnv.PSModulePath;
  delete fallbackEnv.psmodulepath;
  return runRehearsalCommand('powershell.exe', args, fallbackEnv);
}

const REHEARSAL_WINDOWS_REGISTRY_KEYS = [
  'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.cospace.review_bridge',
  'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.cospace.review_bridge',
  'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\com.cospace.review_bridge',
  'HKCU\\Software\\Chromium\\NativeMessagingHosts\\com.cospace.review_bridge',
] as const;

async function windowsRehearsalRegistrations(env: NodeJS.ProcessEnv): Promise<string[]> {
  const present: string[] = [];
  for (const key of REHEARSAL_WINDOWS_REGISTRY_KEYS) {
    const result = await runRehearsalCommand('reg.exe', ['query', key, '/ve'], env, 10_000);
    if (result.status === 0) {
      present.push(key);
      continue;
    }
    if (result.status === 1) continue;
    throw new Error(
      `Cannot inspect Windows browser registration ${key}: ${
        result.output.trim() || `exit ${String(result.status)}`
      }`,
    );
  }
  return present;
}

async function cleanupRehearsalInstall(
  script: string,
  platform: RehearsalPlatform,
  env: NodeJS.ProcessEnv,
  entry: string,
): Promise<string | null> {
  const problems: string[] = [];
  const uninstall = await runRehearsalInstaller(script, platform, env, { uninstall: true });
  if (uninstall.status !== 0) {
    problems.push(`uninstall failed (${String(uninstall.status)}): ${uninstall.output.trim()}`);
  }
  if (existsSync(entry)) problems.push(`installed entry remains at ${entry}`);
  if (platform.os === 'windows') {
    try {
      const remaining = await windowsRehearsalRegistrations(env);
      if (remaining.length) problems.push(`browser registrations remain: ${remaining.join(', ')}`);
    } catch (error) {
      problems.push(error instanceof Error ? error.message : String(error));
    }
  }
  return problems.length > 0 ? problems.join('; ') : null;
}

/**
 * Run the rendered installer from the final site output against its served
 * candidate downloads in an isolated home. The positive install must report the
 * recorded Companion version, and a wrong version, missing archive or altered
 * digest must each fail without leaving an installed entry behind.
 */
export async function rehearseSiteInstallation(
  outputDirectory: string,
  options: { readonly report?: (message: string) => void } = {},
): Promise<{ readonly version: string; readonly blocked: readonly string[] }> {
  const directory = path.resolve(outputDirectory);
  const verified = await verifyBuiltSite(directory, { report: () => {} });
  if (!verified.record.companion)
    throw new Error('Site installer rehearsal requires a recorded Companion download');
  const version = verified.record.companion.version;
  const platform = rehearsalPlatform();
  assertDisposableWindowsRehearsal(process.platform, process.env);
  if (platform.os === 'windows') {
    const existing = await windowsRehearsalRegistrations(process.env);
    if (existing.length > 0)
      throw new Error(
        `Windows site install rehearsal requires no existing CoSpace browser registrations; found ${existing.join(', ')}`,
      );
  }
  const wrongVersion = version === '0.0.1' ? '0.0.2' : '0.0.1';
  const script = path.join(
    directory,
    'install',
    platform.os === 'windows' ? 'install.ps1' : 'install.sh',
  );
  const scriptInfo = await stat(script).catch(() => null);
  if (!scriptInfo?.isFile()) throw new Error(`Built site installer is missing: ${script}`);
  const server = await rehearsalServer(
    directory,
    { expected: version, wrong: wrongVersion },
    platform,
  );
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-site-rehearsal-'));
  const report = options.report ?? (() => {});
  const blocked: string[] = [];
  let preserveRoot = false;
  try {
    const positive = await isolatedRehearsalHome(root, 'positive', platform);
    const positiveEnv = {
      ...positive.env,
      COSPACE_SITE_BASE: server.base,
    };
    server.setFault('none');
    let positiveError: unknown;
    try {
      const install = await runRehearsalInstaller(script, platform, positiveEnv, { version });
      if (install.status !== 0)
        throw new Error(`Built site installer failed: ${install.output.trim()}`);
      if (!existsSync(positive.entry))
        throw new Error(`Built site installer did not create ${positive.entry}`);
      const reported = await runRehearsalCommand(
        positive.entry,
        ['--version'],
        positiveEnv,
        15_000,
      );
      if (reported.status !== 0 || reported.output.trim() !== version)
        throw new Error(
          `Installed Companion reported version ${JSON.stringify(reported.output.trim())}; expected ${version}`,
        );
      report(`Rehearsed built site installer with Companion ${version}`);
    } catch (error) {
      positiveError = error;
    }
    const cleanupProblem = await cleanupRehearsalInstall(
      script,
      platform,
      positiveEnv,
      positive.entry,
    );
    if (cleanupProblem) {
      preserveRoot = true;
      const detail = positiveError instanceof Error ? `${positiveError.message}; ` : '';
      throw new Error(
        `${detail}built site installer cleanup failed: ${cleanupProblem}` +
          (platform.os === 'windows' ? `; kept intended install root at ${positive.entry}` : ''),
      );
    }
    if (positiveError) throw positiveError;

    const scenarios = [
      {
        name: 'missing',
        fault: 'missing' as const,
        version,
        reason: /could not download/iu,
      },
      {
        name: 'bad-digest',
        fault: 'bad-digest' as const,
        version,
        reason: /checksum mismatch/iu,
      },
      {
        name: 'version-mismatch',
        fault: 'version-mismatch' as const,
        version: wrongVersion,
        reason: /trusted installer manifest/iu,
      },
    ];
    for (const scenario of scenarios) {
      const isolated = await isolatedRehearsalHome(root, scenario.name, platform);
      server.setFault(scenario.fault);
      const result = await runRehearsalInstaller(
        script,
        platform,
        { ...isolated.env, COSPACE_SITE_BASE: server.base },
        { version: scenario.version },
      );
      if (result.status === 0)
        throw new Error(`Built site installer did not block ${scenario.name}`);
      if (!scenario.reason.test(result.output))
        throw new Error(
          `Built site installer failed ${scenario.name} for an unexpected reason: ${result.output.trim()}`,
        );
      if (existsSync(isolated.entry))
        throw new Error(`Built site installer leaked an entry after ${scenario.name}`);
      blocked.push(scenario.name);
    }
    if (platform.os === 'windows') {
      const remaining = await windowsRehearsalRegistrations(process.env);
      if (remaining.length > 0)
        throw new Error(
          `Windows site install rehearsal left browser registrations: ${remaining.join(', ')}`,
        );
    }
    return { version, blocked };
  } finally {
    await server.close();
    if (!preserveRoot) await rm(root, { recursive: true, force: true });
  }
}

async function main() {
  const { values } = parseArgs({
    options: {
      built: { type: 'boolean' },
      base: { type: 'string' },
      'wait-for-registry': { type: 'boolean' },
      rehearse: { type: 'boolean' },
    },
    strict: true,
    allowPositionals: false,
  });
  if (values.built && values.base !== undefined)
    throw new Error('pass either --built or --base, not both');
  if (values.rehearse && !values.built)
    throw new Error('--rehearse requires --built so it can run the rendered site scripts');
  const waitForRegistry = values['wait-for-registry'] === true;
  if (values.built) {
    const outputDirectory = path.join(root, 'apps/site/dist');
    await verifyBuiltSite(outputDirectory, {
      waitForRegistry,
      report: console.log,
    });
    if (values.rehearse) {
      const rehearsal = await rehearseSiteInstallation(outputDirectory, { report: console.log });
      console.log(
        `Rehearsed isolated install for Companion ${rehearsal.version}; blocked ${rehearsal.blocked.join(', ')}.`,
      );
    }
    return;
  }
  if (values.base !== undefined) {
    await verifyPublishedSite(values.base, { waitForRegistry, report: console.log });
    return;
  }
  // Source template check used before building.
  const sitePaths = ['apps/site/Site.tsx'];
  const pins = new Set<string>();
  for (const sitePath of sitePaths) {
    const html = await readFile(path.join(root, sitePath), 'utf8');
    pins.add(validateStableSite(html));
  }
  const [pinned] = [...pins];
  if (pins.size !== 1)
    throw new Error(`Published pages disagree on the DSH pin: ${[...pins].join(', ')}`);
  console.log(`Verified stable Pages install commands; DSH pin ${pinned}.`);
}

if (import.meta.main) {
  try {
    await main();
  } catch (error) {
    console.error(
      `verify-site-install-command: ${error instanceof Error ? error.message : String(error)}`,
    );
    process.exitCode = 1;
  }
}
