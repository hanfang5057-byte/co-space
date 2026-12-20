/** Verify that Pages installs stable channels and its DSH pin matches npm latest. */
import { readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { npmLatest, validateStableSite } from './site-install-policy.mts';

const root = path.resolve(import.meta.dirname, '..');
const OS_LABELS: Record<string, string> = { darwin: 'macOS', linux: 'Linux', windows: 'Windows' };

function decodePathname(url: URL): string {
  return decodeURIComponent(url.pathname).replace(/^\/+/u, '');
}

async function requireFile(outputDirectory: string, url: URL): Promise<string> {
  const target = path.resolve(outputDirectory, decodePathname(url));
  const rootDirectory = path.resolve(outputDirectory) + path.sep;
  if (!target.startsWith(rootDirectory))
    throw new Error(`Site download escapes the output: ${url.pathname}`);
  const info = await stat(target).catch(() => null);
  if (!info?.isFile() || info.size === 0)
    throw new Error(`Site download asset is missing or empty: ${url.pathname}`);
  return target;
}

export interface VerifiedSiteDownloads {
  readonly manifestUrl?: string;
  readonly files: readonly string[];
}

/**
 * Verify that every download advertised by a built page exists under its
 * output directory, shares the instruction's origin, and matches the manifest.
 */
export async function verifySiteDownloads(
  html: string,
  outputDirectory: string,
): Promise<VerifiedSiteDownloads> {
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
  if (!manifestUrl && (instruction || companionDownload))
    throw new Error('Built page advertises downloads without a version manifest');
  if (!manifestUrl && hrefs.length === 0) return { files: [] };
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
    await requireFile(outputDirectory, url);
    files.add(decodePathname(url));
  }
  if (manifest) {
    const manifestPath = await requireFile(outputDirectory, manifest);
    const manifestData = JSON.parse(await readFile(manifestPath, 'utf8')) as {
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
      const platform = OS_LABELS[asset.os] ?? asset.os;
      if (!instruction.includes(`- ${platform} ${asset.arch}: ${asset.file}`))
        throw new Error(`Agent instruction does not match manifest asset: ${asset.file}`);
    }
  }
  return { ...(manifestUrl ? { manifestUrl } : {}), files: [...files].sort() };
}

async function main() {
  const built = process.argv.includes('--built');
  const waitForRegistry = process.argv.includes('--wait-for-registry');
  // Both published pages carry the command. Checking only `/` would let the
  // English page drift to another version without anyone noticing.
  const sitePaths = built
    ? ['apps/site/dist/index.html', 'apps/site/dist/en/index.html']
    : ['apps/site/Site.tsx'];
  const pins = new Set<string>();
  for (const sitePath of sitePaths) {
    const html = await readFile(path.join(root, sitePath), 'utf8');
    pins.add(validateStableSite(html));
    if (built) await verifySiteDownloads(html, path.join(root, 'apps/site/dist'));
  }
  const [pinned] = [...pins];
  if (pins.size !== 1)
    throw new Error(`Published pages disagree on the DSH pin: ${[...pins].join(', ')}`);
  if (waitForRegistry) {
    const latestDsh = npmLatest('dsh-plugin-space');
    if (pinned !== latestDsh)
      throw new Error(
        `Pages DSH pin ${pinned} differs from latest ${latestDsh}; rebuild before deploying.`,
      );
    console.log(`Verified DSH latest ${latestDsh} on ${sitePaths.length} page(s).`);
  } else console.log(`Verified stable Pages install commands; DSH pin ${pinned}.`);
}

if (import.meta.main) await main();
