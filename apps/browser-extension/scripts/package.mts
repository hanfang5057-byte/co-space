import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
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
  'skills/cospace-review/SKILL.md',
  'icons/icon16.png',
  'icons/icon32.png',
  'icons/icon48.png',
  'icons/icon128.png',
];
const entries: Zippable = {};
for (const file of files) {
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
