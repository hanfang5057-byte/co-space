import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync, type Zippable } from 'fflate';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const unpacked = path.join(dist, 'unpacked');

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

await mkdir(dist, { recursive: true });
const archive = path.join(dist, 'cospace-browser-extension.zip');
await rm(archive, { force: true });
/**
 * Every local asset the extension pages reference must ship.
 *
 * The allowlist below is the store contract; this scan keeps a page from
 * pointing at a file the archive forgot, which only shows up after install.
 */
async function referencedAssets(page: string): Promise<string[]> {
  const html = await readFile(path.join(unpacked, page), 'utf8');
  const refs = [...html.matchAll(/(?:href|src)="([^"]+)"/g)]
    .map((match) => (match[1] ?? '').split(/[?#]/)[0] ?? '')
    .filter(
      (ref) =>
        ref.length > 0 &&
        !ref.startsWith('#') &&
        !ref.startsWith('//') &&
        !/^[a-z][a-z0-9+.-]*:/i.test(ref),
    );
  for (const ref of refs)
    if (ref.split('/').includes('..'))
      throw new Error(`${page} references a path outside the package: ${ref}`);
  return refs;
}

/** Hashed images emitted by the two entry bundles. */
async function emittedAssets(): Promise<string[]> {
  const entries = await readdir(path.join(unpacked, 'assets'), { withFileTypes: true }).catch(
    () => [],
  );
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => `assets/${entry.name}`)
    .sort();
}

const files = [
  'manifest.json',
  '_locales/en/messages.json',
  '_locales/zh_CN/messages.json',
  'background.bundle.js',
  'popup.html',
  'popup.js',
  'review.html',
  'ui.css',
  'review.bundle.js',
  'review.bundle.css',
  'preview.js',
  'preview.css',
  'icons/icon16.png',
  'icons/icon24.png',
  'icons/icon32.png',
  'icons/icon48.png',
  'icons/icon128.png',
];
for (const page of ['popup.html', 'review.html']) {
  for (const asset of await referencedAssets(page)) {
    if (!files.includes(asset)) files.push(asset);
  }
}
for (const asset of await emittedAssets()) if (!files.includes(asset)) files.push(asset);
const entries: Zippable = {};
for (const file of files) {
  if (/\.(?:map|ts|tsx|mts)$/.test(file))
    throw new Error(`Refusing to package a non-shipping file: ${file}`);
  const content = await readFile(path.join(unpacked, file));
  if (file === 'manifest.json') {
    const parsed: unknown = JSON.parse(content.toString('utf8'));
    if (!isRecord(parsed)) {
      throw new Error('Browser extension manifest must be a JSON object.');
    }
    const { key: _developmentKey, ...storeManifest } = parsed;
    entries[file] = Buffer.from(`${JSON.stringify(storeManifest, null, 2)}\n`);
  } else {
    entries[file] = content;
  }
}
await writeFile(
  archive,
  zipSync(entries, {
    level: 9,
    mtime: new Date('1980-01-01T00:00:00.000Z'),
    os: 0,
  }),
);
console.log(`Packaged Chrome extension: ${archive}`);
