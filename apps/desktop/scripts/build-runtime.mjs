import { spawnSync } from 'node:child_process';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';

const LOCAL_PROTOCOL_VERSION = 3;
const LOCAL_DATA_LAYOUT_VERSION = 4;

const appDir = path.resolve(import.meta.dirname, '..');
const output = path.join(appDir, 'build/runtime');
const web = path.join(output, 'web');
await rm(output, { recursive: true, force: true });
await mkdir(web, { recursive: true });
for (const name of ['index.html', 'app.js', 'app.css']) {
  await cp(path.join(appDir, 'build/webapp', name), path.join(web, name));
}
const root = path.resolve(appDir, '../..');
const profile = process.env.COSPACE_RUST_PROFILE === 'debug' ? 'debug' : 'release';
const args = ['build', ...(profile === 'release' ? ['--release'] : []), '-p', 'cospace-local-runtime', '--bin', 'daemon', '-p', 'cospace-transport-mcp', '--bin', 'cospace-transport-mcp'];
const result = spawnSync('cargo', args, { cwd: root, env: process.env, stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) throw new Error(`Rust runtime build failed: ${result.status}`);
const suffix = process.platform === 'win32' ? '.exe' : '';
for (const [source, destination] of [['daemon', 'daemon'], ['cospace-transport-mcp', 'mcp']]) {
  await cp(path.join(root, 'target', profile, `${source}${suffix}`), path.join(output, `${destination}${suffix}`));
}
const manifest = JSON.parse(await readFile(path.join(appDir, 'package.json'), 'utf8'));
await writeFile(path.join(output, 'package.json'), `${JSON.stringify({ version: manifest.version, protocolVersion: LOCAL_PROTOCOL_VERSION, dataLayoutVersion: LOCAL_DATA_LAYOUT_VERSION, backend: 'rust' }, null, 2)}\n`);
