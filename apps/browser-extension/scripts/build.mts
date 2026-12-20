import { build, type BuildOptions } from 'esbuild';
import { cp, mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeIcons } from './icons.mts';
import { BROWSER_EXTENSION_VERSION } from '../version.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const debug = process.argv.includes('--debug') || process.env.COSPACE_DEBUG_BUILD === '1';
// Keep the local debug package separate from the release package: a developer
// build must never overwrite or get published from the store archive inputs.
const output = path.join(root, debug ? 'dist/dev-unpacked' : 'dist/unpacked');
// Build into a private staging directory and swap it in at the end: two builds
// sharing one output used to clear and repopulate the same tree, and a failed
// build left a half-written package behind.
const staging = path.join(root, `dist/.unpacked-${process.pid}`);
await rm(staging, { recursive: true, force: true });
await mkdir(staging, { recursive: true });

process.env.COSPACE_LOCALES_DIR = staging;
// The message map is a tracked source artefact; the product build only needs the
// catalogs next to the pages.
process.env.COSPACE_SKIP_MESSAGE_MAP = '1';
await import('../../../scripts/generate-locales.mjs');

// Icons are rasterised from the brand master at build time; shipping a
// hand-exported copy is what let the toolbar mark drift and blur.
// popup-tokens.css is generated from the theme contract; the popup is a
// standalone document, so it must ship the token defaults itself.
const staticFiles = ['manifest.json', 'popup.html', 'review.html', 'ui.css', 'popup-tokens.css'];
await Promise.all([
  ...staticFiles.map((file) =>
    cp(path.join(root, file), path.join(staging, file), { recursive: true }),
  ),
  writeIcons(path.join(staging, 'icons')),
]);

// Images ship as hashed files instead of being inlined: the popup and the work
// surface share the same avatars, and base64 copies in both bundles doubled the
// download. `assetNames` keeps one copy per content hash.
const assetOptions: BuildOptions = {
  outdir: staging,
  bundle: true,
  platform: 'browser',
  target: 'chrome120',
  jsx: 'automatic',
  minify: true,
  sourcemap: false,
  assetNames: 'assets/[name]-[hash]',
  loader: { '.css': 'css', '.svg': 'dataurl', '.png': 'file' },
};
const defines = {
  __COSPACE_BUILD_VERSION__: JSON.stringify(BROWSER_EXTENSION_VERSION),
  __COSPACE_DEBUG_BUILD__: debug ? 'true' : 'false',
};
try {
  await build({
    ...assetOptions,
    define: defines,
    entryPoints: [{ in: path.join(root, 'review-entry.tsx'), out: 'review.bundle' }],
    format: 'iife',
    // The workbench prints this next to the brand; without the define a packaged
    // build advertises itself as “development”.
  });
  await build({
    ...assetOptions,
    define: defines,
    entryPoints: [{ in: path.join(root, 'preview-entry.tsx'), out: 'preview' }],
    loader: { ...assetOptions.loader, '.png': 'dataurl' },
    format: 'iife',
  });
  await build({
    entryPoints: [path.join(root, 'background.ts')],
    outfile: path.join(staging, 'background.bundle.js'),
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: 'chrome120',
    define: defines,
    minify: true,
    sourcemap: false,
  });
  await build({
    ...assetOptions,
    define: defines,
    entryPoints: [{ in: path.join(root, 'popup-entry.tsx'), out: 'popup' }],
    format: 'esm',
  });
} catch (error) {
  await rm(staging, { recursive: true, force: true });
  throw error;
}

await rm(output, { recursive: true, force: true });
await rename(staging, output);
console.log(
  `Built the ${debug ? 'debug' : 'release'} extension package at ${path.relative(root, output)}.`,
);
