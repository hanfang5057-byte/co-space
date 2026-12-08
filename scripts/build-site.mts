import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { build } from 'esbuild';
import path from 'node:path';
import brand from '../packages/brand/metadata.json' with { type: 'json' };
import { fileURLToPath } from 'node:url';
import { npmLatest, renderStableSite, validateStableSite } from './site-install-policy.mts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'apps/site/dist');

await rm(output, { recursive: true, force: true });
await mkdir(path.join(output, 'assets'), { recursive: true });
await mkdir(path.join(output, 'privacy/browser-extension'), { recursive: true });
await Promise.all([
  cp(path.join(root, 'apps/site/styles.css'), path.join(output, 'styles.css')),
  cp(path.join(root, brand.icon), path.join(output, 'assets/cospace-icon.svg')),
  cp(path.join(root, 'assets/preview.png'), path.join(output, 'assets/preview.png')),
  cp(
    path.join(root, 'assets/preview-desktop.png'),
    path.join(output, 'assets/preview-desktop.png'),
  ),
  cp(
    path.join(root, 'apps/site/privacy-browser-extension.html'),
    path.join(output, 'privacy/browser-extension/index.html'),
  ),
]);
await build({
  entryPoints: [path.join(root, 'apps/site/site.ts')],
  outfile: path.join(output, 'site.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2022',
  minify: true,
});

const source = await readFile(path.join(root, 'apps/site/index.html'), 'utf8');
const html = process.argv.includes('--registry-latest')
  ? renderStableSite(source, npmLatest('dsh-plugin-space'))
  : source;
validateStableSite(html);
if (/\{\{[A-Z_]+\}\}/.test(html))
  throw new Error('The site build left an unresolved placeholder in index.html');
await writeFile(path.join(output, 'index.html'), html);

console.log(`Built static site at ${path.relative(root, output)}`);
