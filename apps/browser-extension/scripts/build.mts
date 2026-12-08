import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(root, '../..');
const output = path.join(root, 'dist/unpacked');
execFileSync(
  process.execPath,
  [path.join(repoRoot, 'scripts/browser-extension-release-intent.mts'), 'check'],
  { cwd: repoRoot, stdio: 'inherit' },
);
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });
await Promise.all(
  ['manifest.json', 'popup.html', 'settings.html', 'review.html', 'ui.css', 'icons'].map((file) =>
    cp(path.join(root, file), path.join(output, file), { recursive: true }),
  ),
);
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
for (const entry of ['popup', 'settings', 'version']) {
  await build({
    entryPoints: [path.join(root, `${entry}.ts`)],
    outfile: path.join(output, `${entry}.js`),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'chrome120',
    minify: false,
  });
}
console.log('Built the shared review-ui and extension service worker bundles.');
