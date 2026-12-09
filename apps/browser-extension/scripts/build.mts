import { build } from 'esbuild';
import { cp, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cospaceReviewSkill } from '../../../packages/agent-contract/src/index.ts';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'dist/unpacked');
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await import('../../../scripts/generate-locales.mjs');
await Promise.all(
  ['manifest.json', 'popup.html', 'review.html', 'ui.css', 'icons'].map((file) =>
    cp(path.join(root, file), path.join(output, file), { recursive: true }),
  ),
);
const skillDirectory = path.join(output, 'skills/cospace-review');
await mkdir(skillDirectory, { recursive: true });
await writeFile(path.join(skillDirectory, 'SKILL.md'), cospaceReviewSkill());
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
});
console.log('Built the shared review-ui and extension service worker bundles.');
