import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inspectTarball } from './verify-tarball.mjs';

const repoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const release = JSON.parse(await readFile(path.join(repoDir, 'release/npm-version.json'), 'utf8'));
const manifestPath = path.join(repoDir, 'adapters/dsh/package.json');
const adapterPath = path.join(repoDir, 'adapters/dsh/adapter.json');
const lockPath = path.join(repoDir, 'package-lock.json');
const packDir = path.join(repoDir, 'dist/npm-packages');
if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(release.version)) {
  throw new Error(`Invalid npm release version: ${release.version}`);
}

const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
const adapter = JSON.parse(await readFile(adapterPath, 'utf8'));
const lock = JSON.parse(await readFile(lockPath, 'utf8'));
// The published plugin ships the Local Server runtime and inlines that package's
// version at build time. If the release marker disagreed with it, the staged
// package would advertise one version while requesting another from the daemon,
// and two hosts would replace each other forever. Refuse before rewriting.
const runtimeManifest = JSON.parse(await readFile(path.join(repoDir, 'apps/local-server/package.json'), 'utf8'));
const disagreements = [
  ['apps/local-server/package.json', runtimeManifest.version],
  ['adapters/dsh/package.json', manifest.version],
  ['adapters/dsh/adapter.json', adapter.version],
].filter(([, version]) => version !== release.version).map(([file, version]) => `${file} is ${version}`);
if (disagreements.length > 0) {
  throw new Error(`Release ${release.version} disagrees with the runtime version sources: ${disagreements.join(', ')}. Update them together before packing.`);
}
manifest.version = release.version;
adapter.version = release.version;
lock.packages['adapters/dsh'].version = release.version;
lock.packages['apps/local-server'].version = release.version;
await Promise.all([
  writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`),
  writeFile(adapterPath, `${JSON.stringify(adapter, null, 2)}\n`),
  writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`),
]);

const run = (command, args) => execFileSync(command, args, { cwd: repoDir, stdio: 'inherit' });
run(process.execPath, ['scripts/build-client.mjs']);
run(process.execPath, ['scripts/build-dsh.mjs']);
run(process.execPath, ['scripts/verify-dsh-package.mjs']);
await mkdir(packDir, { recursive: true });
await rm(path.join(packDir, `dsh-plugin-space-${release.version}.tgz`), { force: true });
run('npm', ['pack', './dist/dsh-plugin', '--pack-destination', packDir]);

// Validate the bytes we are about to publish, not just the package directory:
// a truncated tar stream still produces a matching `dist.integrity` on the
// registry and only fails later, inside a user's package manager.
const tarball = path.join(packDir, `dsh-plugin-space-${release.version}.tgz`);
const { entries } = inspectTarball(await readFile(tarball), path.basename(tarball));
if (entries.length === 0) throw new Error(`${path.basename(tarball)}: archive contains no entries`);
console.log(`Verified ${entries.length} tarball entries and the end-of-archive terminator.`);
console.log(`Packed dsh-plugin-space ${release.version} into ${packDir}`);
