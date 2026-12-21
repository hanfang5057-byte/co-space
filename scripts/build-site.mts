import { chmod, cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { build } from 'esbuild';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import brand from '../packages/brand/metadata.json' with { type: 'json' };
import { fileURLToPath } from 'node:url';
import { verifyLocalCompanionDownloads } from './verify-companion-assets.mts';
import type { CompanionDownloads, ExtensionDownload } from '../apps/site/companion-downloads.ts';
import { npmLatest, validateStableSite } from './site-install-policy.mts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'apps/site/dist');
const downloads = path.join(root, 'apps/site/downloads');
const STABLE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;
const COMMIT = /^[a-f0-9]{40}$/;
const RELEASE_BUILD = process.argv.includes('--require-companion-downloads');
const RELEASE_RECORD = 'site-release.json';
/** Where the published site lives; overridable for an EdgeOne Makers domain. */
const DEFAULT_SITE_BASE_URL = 'https://cospace.hakov.cn';

/** Resolve the exact source commit bound into the published release record. */
function resolveSourceCommit(): string | null {
  const configured = process.env.COSPACE_SITE_COMMIT?.trim() ?? process.env.GITHUB_SHA?.trim();
  if (configured) {
    if (!COMMIT.test(configured))
      throw new Error('COSPACE_SITE_COMMIT/GITHUB_SHA must be a full lowercase commit SHA');
    return configured;
  }
  const git = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' });
  const commit = git.status === 0 ? git.stdout.trim() : '';
  if (COMMIT.test(commit)) return commit;
  if (RELEASE_BUILD)
    throw new Error(
      'A release site build requires a full source commit (run from a git checkout or set COSPACE_SITE_COMMIT).',
    );
  return null;
}

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

/** Read one `--flag value` or `--flag=value` argument. */
function optionValue(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  if (index >= 0) {
    const value = process.argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error(`--${name} needs a value`);
    return value;
  }
  return process.argv
    .find((argument) => argument.startsWith(`--${name}=`))
    ?.slice(`--${name}=`.length);
}

/** Absolute base URL used in the copyable Agent install instruction. */
function siteBaseUrl(): string {
  const value =
    optionValue('base-url') ??
    // `COSPACE_SITE_BASE` is the variable the Node-free installers honor, so a
    // Makers deployment can point both the page instruction and install.sh at
    // the same host with one setting.
    process.env.COSPACE_SITE_BASE_URL ??
    process.env.COSPACE_SITE_BASE ??
    DEFAULT_SITE_BASE_URL;
  let base: URL;
  try {
    base = new URL(value.endsWith('/') ? value : `${value}/`);
  } catch {
    throw new Error(`The site base URL is not valid: ${JSON.stringify(value)}`);
  }
  if (base.protocol !== 'https:' && base.protocol !== 'http:')
    throw new Error(`The site base URL must use http or https; received ${base.protocol}`);
  return base.href;
}

async function fileExists(target: string): Promise<boolean> {
  return stat(target).then(
    () => true,
    (error: unknown) => {
      if (typeof error === 'object' && error !== null && 'code' in error && error.code === 'ENOENT')
        return false;
      throw error;
    },
  );
}

/** Validate downloads before replacing the existing site output. */
let installerPins = '';
async function prepareCompanionDownloads(): Promise<CompanionDownloads | null> {
  const companionDirectory = path.join(downloads, 'browser-companion');
  if (!(await fileExists(companionDirectory))) {
    if (RELEASE_BUILD)
      throw new Error(
        'Companion downloads are missing. Run `node scripts/fetch-companion-assets.mts` before publishing the site.',
      );
    return null;
  }
  const published = await verifyLocalCompanionDownloads(companionDirectory, {
    requireAllPlatforms: RELEASE_BUILD,
  }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `${message}\nRestore the complete tree with \`node scripts/fetch-companion-assets.mts\`.`,
      { cause: error },
    );
  });
  const skill = published.manifest.skills.find(
    (s) => s.name === 'cospace-review' && s.path === 'skills/cospace-review/SKILL.md',
  );
  if (!skill) throw new Error('missing installer skill');
  installerPins = published.manifest.assets
    .map((asset) => {
      if (asset.file !== `cospace-companion-${asset.os}-${asset.arch}.${asset.format}`)
        throw new Error('unexpected installer filename');
      return [published.version, asset.file, asset.sha256, skill.sha256].join('|');
    })
    .join('\n');
  const versionDirectory = `downloads/browser-companion/${published.version}/`;
  const base = siteBaseUrl();
  return {
    companionVersion: published.version,
    manifestUrl: new URL(`${versionDirectory}manifest.json`, base).href,
    assets: published.manifest.assets.map((asset) => ({
      os: asset.os,
      arch: asset.arch,
      format: asset.format,
      file: asset.file,
      href: new URL(`${versionDirectory}${asset.file}`, base).href,
      size: asset.size,
      sha256: asset.sha256,
    })),
  };
}

/**
 * Resolve the DSH version the page advertises.
 *
 * The default is the latest published npm version, not the checked-in literal:
 * a deploy built without the flag used to keep an old pin and silently send
 * users to a stale release. `--offline` keeps local/offline builds working and
 * pins the release intent instead.
 */
async function resolveDshVersion(): Promise<string> {
  const marker = JSON.parse(
    await readFile(path.join(root, 'release/npm-version.json'), 'utf8'),
  ) as { version?: unknown };
  const releaseVersion = marker.version;
  if (typeof releaseVersion !== 'string' || !STABLE.test(releaseVersion))
    throw new Error('release/npm-version.json does not contain a stable version');
  if (process.argv.includes('--offline')) {
    console.warn(
      `build-site: --offline pins dsh-plugin-space@${releaseVersion}; the page may lag the registry.`,
    );
    return releaseVersion;
  }
  try {
    return npmLatest('dsh-plugin-space');
  } catch (error: unknown) {
    throw new Error(
      `Cannot resolve the latest published dsh-plugin-space version (${
        error instanceof Error ? error.message : String(error)
      }). Re-run with --offline to pin ${releaseVersion}, or fix registry access.`,
    );
  }
}

/**
 * Publish the browser-extension archive beside the page.
 *
 * The stores are still reviewing the extension, so the page offers the same
 * package the store submission uses. The package must match the release marker:
 * serving a stale zip is the same class of bug as a stale DSH pin.
 */
async function prepareExtensionDownload(
  outputDirectory: string,
): Promise<ExtensionDownload | null> {
  const archive = path.join(root, 'apps/browser-extension/dist/cospace-browser-extension.zip');
  if (!(await fileExists(archive))) return null;
  const manifestPath = path.join(root, 'apps/browser-extension/dist/unpacked/manifest.json');
  const manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as { version?: unknown };
  const version = manifest.version;
  if (typeof version !== 'string' || !STABLE.test(version))
    throw new Error(`${path.relative(root, manifestPath)} does not contain a stable version`);
  const marker = JSON.parse(
    await readFile(path.join(root, 'release/browser-extension-version.json'), 'utf8'),
  ) as { version?: unknown };
  if (marker.version !== version)
    throw new Error(
      `The extension archive is ${version} but release/browser-extension-version.json is ${String(
        marker.version,
      )}; rebuild the extension before building the site.`,
    );
  const directory = path.join(outputDirectory, 'downloads/browser-extension');
  await mkdir(directory, { recursive: true });
  const file = `cospace-browser-extension-${version}.zip`;
  const target = path.join(directory, file);
  await cp(archive, target);
  const bytes = await readFile(target);
  return {
    version,
    href: new URL(`downloads/browser-extension/${file}`, siteBaseUrl()).href,
    file,
    size: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

/** Token the installers carry until a deployment pins its own host. */
const SITE_BASE_TOKEN = '__COSPACE_SITE_BASE__';

/**
 * Publish the Node-free installers beside the page.
 *
 * The extension popup tells users to fetch `<site>/install/install.sh`, so a
 * site built without these files returns 404 for its own instructions. Both
 * hosts (GitHub Pages and EdgeOne Makers) therefore get the installers from
 * this build, with the token replaced by the configured site base. The
 * checked-in sources keep the token for `scripts/check-site-base.mts`.
 */
async function publishInstallers(outputDirectory: string): Promise<string> {
  const base = siteBaseUrl().replace(/\/+$/, '');
  const directory = path.join(outputDirectory, 'install');
  await mkdir(directory, { recursive: true });
  for (const [source, destination, mode] of [
    ['install/install.sh', 'install.sh', 0o755],
    ['install/install.ps1', 'install.ps1', 0o644],
  ] as const) {
    const text = await readFile(path.join(root, source), 'utf8').catch((error: unknown) => {
      throw new Error(
        `Cannot read ${source}, which the published site serves at /install/${path.basename(source)} ` +
          `(${error instanceof Error ? error.message : String(error)}).`,
      );
    });
    if (!text.includes(SITE_BASE_TOKEN))
      console.warn(
        `build-site: ${source} no longer contains ${SITE_BASE_TOKEN}; the published installer keeps its own default host.`,
      );
    // Replace only the default-value occurrence. Both installers also compare
    // against the token as a sentinel for "no site configured", so replacing
    // every occurrence would make that fallback overwrite the host we just set.
    const index = text.indexOf(SITE_BASE_TOKEN);
    const rendered =
      index < 0
        ? text
        : `${text.slice(0, index)}${base}${text.slice(index + SITE_BASE_TOKEN.length)}`;
    await writeFile(
      path.join(directory, destination),
      rendered.replace('__COSPACE_INSTALL_PINS__', installerPins),
    );
    await chmod(path.join(directory, destination), mode);
  }
  return base;
}

const sourceCommit = resolveSourceCommit();
const companion = await prepareCompanionDownloads();
await rm(output, { recursive: true, force: true });
await mkdir(path.join(output, 'assets'), { recursive: true });
await mkdir(path.join(output, 'privacy/browser-extension'), { recursive: true });
await Promise.all([
  cp(path.join(root, 'apps/site/styles.css'), path.join(output, 'styles.css')),
  cp(path.join(root, brand.icon), path.join(output, 'assets/cospace-icon.svg')),
  cp(
    path.join(root, 'assets/extension-workbench-zh.png'),
    path.join(output, 'assets/extension-workbench-zh.png'),
  ),
  cp(
    path.join(root, 'assets/extension-workbench-en.png'),
    path.join(output, 'assets/extension-workbench-en.png'),
  ),
]);
await mkdir(path.join(output, 'privacy/browser-extension'), { recursive: true });
// Serve the plugin market from this host as well: the documented index currently
// lives on raw.githubusercontent.com, which mainland users cannot reach reliably.
await mkdir(path.join(output, 'market'), { recursive: true });
await cp(path.join(root, 'market/icons'), path.join(output, 'market/icons'), { recursive: true });
await cp(path.join(root, 'market/index.json'), path.join(output, 'market/index.json'));
if (companion) await cp(downloads, path.join(output, 'downloads'), { recursive: true });
const extension = await prepareExtensionDownload(output);
const installerBase = await publishInstallers(output);
const dshVersion = await resolveDshVersion();
const companionDefine = {
  __COSPACE_COMPANION_DOWNLOADS__: JSON.stringify(companion),
  __COSPACE_EXTENSION_DOWNLOAD__: JSON.stringify(extension),
  __COSPACE_DSH_VERSION__: JSON.stringify(dshVersion),
};
for (const [entry, outfile] of [
  ['site-entry.tsx', 'site.js'],
  ['privacy-entry.tsx', 'privacy.js'],
] as const) {
  await build({
    entryPoints: [path.join(root, 'apps/site', entry)],
    outfile: path.join(output, outfile),
    bundle: true,
    define: companionDefine,
    format: 'esm',
    platform: 'browser',
    target: 'es2022',
    minify: true,
  });
}

const rendererPath = path.join(root, '.site-render-pages.mjs');
await build({
  entryPoints: [path.join(root, 'apps/site/render-entry.tsx')],
  outfile: rendererPath,
  bundle: true,
  define: companionDefine,
  external: ['react', 'react-dom'],
  format: 'esm',
  platform: 'node',
  target: 'node22',
});
try {
  const renderer = (await import(pathToFileURL(rendererPath).href)) as {
    renderSite: (lang: 'zh' | 'en', version: string) => string;
    renderPrivacyPage: () => string;
  };
  for (const [lang, template, destination] of [
    ['zh', 'index.html', 'index.html'],
    ['en', 'en.html', 'en/index.html'],
  ] as const) {
    const source = await readFile(path.join(root, 'apps/site', template), 'utf8');
    const markup = renderer.renderSite(lang, dshVersion);
    const html = source.replace('<div id="root"></div>', `<div id="root">${markup}</div>`);
    validateStableSite(html);
    if (/\{\{[A-Z_]+\}\}/.test(html))
      throw new Error(`The site build left an unresolved placeholder in ${template}`);
    await mkdir(path.dirname(path.join(output, destination)), { recursive: true });
    await writeFile(path.join(output, destination), html);
  }

  const privacySource = await readFile(path.join(root, 'apps/site/privacy.html'), 'utf8');
  const privacyHtml = privacySource.replace(
    '<div id="root"></div>',
    `<div id="root">${renderer.renderPrivacyPage()}</div>`,
  );
  await writeFile(path.join(output, 'privacy/browser-extension/index.html'), privacyHtml);
} finally {
  await rm(rendererPath, { force: true });
}

const installerHashes = Object.fromEntries(
  await Promise.all(
    ['install.sh', 'install.ps1'].map(async (name) => {
      const bytes = await readFile(path.join(output, 'install', name));
      return [`install/${name}`, sha256(bytes)] as const;
    }),
  ),
);
const pageHashes = Object.fromEntries(
  await Promise.all(
    [['index.html', 'index.html'] as const, ['en/index.html', 'en/index.html'] as const].map(
      async ([pathName, relative]) => {
        const bytes = await readFile(path.join(output, relative));
        return [pathName, sha256(bytes)] as const;
      },
    ),
  ),
);
const companionRelease = companion
  ? {
      version: companion.companionVersion,
      manifestUrl: companion.manifestUrl,
      manifestSha256: sha256(
        await readFile(
          path.join(
            output,
            'downloads/browser-companion',
            companion.companionVersion,
            'manifest.json',
          ),
        ),
      ),
      latestJsonSha256: sha256(
        await readFile(path.join(output, 'downloads/browser-companion/latest.json')),
      ),
      latestTxt: (
        await readFile(path.join(output, 'downloads/browser-companion/latest.txt'), 'utf8')
      ).trim(),
    }
  : null;
const releaseRecord = {
  schemaVersion: 1,
  sourceCommit,
  siteBaseUrl: installerBase,
  dshVersion,
  extension: extension
    ? {
        version: extension.version,
        file: extension.file,
        sha256: extension.sha256,
        size: extension.size,
      }
    : null,
  companion: companionRelease,
  installers: installerHashes,
  pages: pageHashes,
};
await writeFile(path.join(output, RELEASE_RECORD), `${JSON.stringify(releaseRecord, null, 2)}\n`);

console.log(`Built static site at ${path.relative(root, output)}`);
console.log(`DSH install command pinned to ${dshVersion}`);
console.log(
  extension
    ? `Copied browser-extension ${extension.version} (${extension.file})`
    : 'No browser-extension archive built; the install page points at the source tree.',
);
console.log(
  companion
    ? `Copied Companion ${companion.companionVersion} downloads (${companion.assets.length} platform(s))`
    : 'No Companion downloads published; the install page shows the pending state.',
);
console.log(`Published installers for ${installerBase}`);
