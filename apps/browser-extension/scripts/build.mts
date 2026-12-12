import { build } from 'esbuild';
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
await build({
  entryPoints: [path.join(root, 'review-entry.tsx')],
  outfile: path.join(output, 'review.bundle.js'),
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'chrome120',
  jsx: 'automatic',
  minify: true,
  sourcemap: false,
  loader: { '.css': 'css', '.svg': 'dataurl', '.png': 'dataurl' },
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
  entryPoints: [path.join(root, 'popup-entry.tsx')],
  outfile: path.join(output, 'popup.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'chrome120',
  jsx: 'automatic',
  minify: true,
  // Agent avatars are shared with the review UI, so the popup needs the same
  // image loader as the review bundle.
  loader: { '.svg': 'dataurl', '.png': 'dataurl' },
});
console.log('Built the shared review-ui and extension service worker bundles.');
