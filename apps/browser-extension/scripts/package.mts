import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, mkdir, mkdtemp, rm, utimes } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const execFileAsync = promisify(execFile);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');
const unpacked = path.join(dist, 'unpacked');
await mkdir(dist, { recursive: true });
const archive = path.join(dist, 'cospace-browser-extension.zip');
await rm(archive, { force: true });
const files = [
  'manifest.json',
  'background.bundle.js',
  'popup.html',
  'popup.js',
  'settings.html',
  'settings.js',
  'version.js',
  'review.html',
  'ui.css',
  'review.bundle.js',
  'review.bundle.css',
  'icons/icon16.png',
  'icons/icon32.png',
  'icons/icon48.png',
  'icons/icon128.png',
];
const staging = await mkdtemp(path.join(os.tmpdir(), 'cospace-browser-extension-'));
try {
  const zipEpoch = new Date('1980-01-01T00:00:00Z');
  for (const file of files) {
    const staged = path.join(staging, file);
    await mkdir(path.dirname(staged), { recursive: true });
    await copyFile(path.join(unpacked, file), staged);
    await utimes(staged, zipEpoch, zipEpoch);
  }
  await execFileAsync('zip', ['-X', '-q', archive, ...files], {
    cwd: staging,
    env: { ...process.env, TZ: 'UTC' },
  });
} finally {
  await rm(staging, { recursive: true, force: true });
}
console.log(`Packaged Chrome extension: ${archive}`);
