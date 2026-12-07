import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(root, '../..');
execFileSync(
  process.execPath,
  [path.join(repoRoot, 'scripts/browser-extension-release-intent.mts'), 'check'],
  { cwd: repoRoot, stdio: 'inherit' },
);
await build({
  entryPoints: [path.join(root, 'review-entry.tsx')],
  outfile: path.join(root, 'review.bundle.js'),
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
  outfile: path.join(root, 'background.bundle.js'),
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
    outfile: path.join(root, `${entry}.js`),
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: 'chrome120',
    minify: false,
  });
}
console.log('Built the shared review-ui and extension service worker bundles.');
