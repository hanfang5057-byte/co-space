import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { zipSync, type Zippable } from 'fflate';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const unpacked = path.join(dist, 'unpacked');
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
  entries[file] = await readFile(path.join(unpacked, file));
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
