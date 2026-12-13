import { build, type BuildOptions } from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { writeIcons } from './icons.mts';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'dist/unpacked');
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await import('../../../scripts/generate-locales.mjs');
// Icons are rasterised from the brand master at build time; shipping a
// hand-exported copy is what let the toolbar mark drift and blur.
// popup-tokens.css is generated from the theme contract; the popup is a
// standalone document, so it must ship the token defaults itself.
const staticFiles = ['manifest.json', 'popup.html', 'review.html', 'ui.css', 'popup-tokens.css'];
await Promise.all([
  ...staticFiles.map((file) =>
    cp(path.join(root, file), path.join(output, file), { recursive: true }),
  ),
  writeIcons(path.join(output, 'icons')),
]);
// Images ship as hashed files instead of being inlined: the popup and the work
// surface share the same avatars, and base64 copies in both bundles doubled the
// download. `assetNames` keeps one copy per content hash.
const assetOptions: BuildOptions = {
  outdir: output,
  bundle: true,
  platform: 'browser',
  target: 'chrome120',
  jsx: 'automatic',
  minify: true,
  sourcemap: false,
  assetNames: 'assets/[name]-[hash]',
  loader: { '.css': 'css', '.svg': 'dataurl', '.png': 'file' },
};
await build({
  ...assetOptions,
  entryPoints: [{ in: path.join(root, 'review-entry.tsx'), out: 'review.bundle' }],
  format: 'iife',
});
await build({
  entryPoints: [path.join(root, 'background.ts')],
  outfile: path.join(output, 'background.bundle.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome120',
  minify: true,
  sourcemap: false,
});
await build({
  ...assetOptions,
  entryPoints: [{ in: path.join(root, 'popup-entry.tsx'), out: 'popup' }],
  format: 'esm',
});
console.log('Built the shared review-ui and extension service worker bundles.');
