import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(appDir, '../..');
const manifest = JSON.parse(await readFile(path.join(appDir, 'package.json'), 'utf8'));
const out = process.env.COSPACE_PACK_DESTINATION ? path.resolve(process.env.COSPACE_PACK_DESTINATION) : path.join(root, 'dist/npm-packages');
execFileSync(process.execPath, [path.join(appDir, 'scripts/build.mjs')], { cwd: root, stdio: 'inherit' });
execFileSync(process.execPath, [path.join(appDir, 'scripts/verify-package.mjs')], { cwd: root, stdio: 'inherit' });
await mkdir(out, { recursive: true });
const tarball = path.join(out, `${manifest.name}-${manifest.version}.tgz`);
await rm(tarball, { force: true });
const npmCache = await mkdtemp(path.join(tmpdir(), 'cospace-npm-pack-cache-'));
const staging = await mkdtemp(path.join(tmpdir(), 'cospace-local-server-package-'));
try {
  const publishManifest = { ...manifest };
  delete publishManifest.private;
  if (!Array.isArray(manifest.files) || manifest.files.length === 0) throw new Error('Local Server package files must be explicitly declared before packing');
  await writeFile(path.join(staging, 'package.json'), `${JSON.stringify(publishManifest, null, 2)}\n`);
  await Promise.all(manifest.files.map(file => {
    const relative = file.replace(/\/$/, '');
    return cp(path.join(appDir, relative), path.join(staging, relative), { recursive: true });
  }));
  execFileSync('npm', ['pack', staging, '--cache', npmCache, '--pack-destination', out], { cwd: root, stdio: 'inherit' });
} finally {
  await Promise.all([rm(npmCache, { recursive: true, force: true }), rm(staging, { recursive: true, force: true })]);
}
console.log(`Packed ${manifest.name}@${manifest.version} at ${tarball}`);
