import { build } from 'esbuild';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
await build({ entryPoints: [path.join(root, 'review-entry.jsx')], outfile: path.join(root, 'review.bundle.js'), bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', jsx: 'automatic', minify: true, sourcemap: false, loader: { '.css': 'css', '.svg': 'dataurl', '.png': 'dataurl' } });
await build({ entryPoints: [path.join(root, 'background.js')], outfile: path.join(root, 'background.bundle.js'), bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', minify: true, sourcemap: false });
console.log('Built the shared review-ui and extension service worker bundles.');
