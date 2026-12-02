import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import brand from '../packages/brand/metadata.json' with { type: 'json' };
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const output = path.join(root, 'dist/site');
const repository = 'hanfang5057-byte/co-space';
const releasesUrl = `https://github.com/${repository}/releases`;

await rm(output, { recursive: true, force: true });
await mkdir(path.join(output, 'assets'), { recursive: true });
await Promise.all([
  cp(path.join(root, 'apps/site/styles.css'), path.join(output, 'styles.css')),
  cp(path.join(root, 'apps/site/site.js'), path.join(output, 'site.js')),
  cp(path.join(root, brand.icon), path.join(output, 'assets/cospace-icon.svg')),
  cp(path.join(root, 'assets/preview.png'), path.join(output, 'assets/preview.png')),
  cp(path.join(root, 'assets/preview-desktop.png'), path.join(output, 'assets/preview-desktop.png')),
]);

const replacements = { '{{RELEASES}}': releasesUrl };

const source = await readFile(path.join(root, 'apps/site/index.html'), 'utf8');
const html = Object.entries(replacements)
  .reduce((text, [placeholder, value]) => text.split(placeholder).join(value), source);
if (/\{\{[A-Z_]+\}\}/.test(html)) throw new Error('The site build left an unresolved placeholder in index.html');
await writeFile(path.join(output, 'index.html'), html);

console.log(`Built static site at ${path.relative(root, output)}`);
