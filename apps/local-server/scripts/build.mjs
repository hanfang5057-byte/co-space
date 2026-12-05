import { build } from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LOCAL_DATA_LAYOUT_VERSION, LOCAL_PROTOCOL_VERSION } from '../../../packages/local-runtime/src/paths.js';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(appDir, '../..');
const output = process.env.COSPACE_BUILD_OUTPUT ? path.resolve(process.env.COSPACE_BUILD_OUTPUT) : path.join(appDir, 'dist');
const web = path.join(output, 'web');
const manifest = JSON.parse(await readFile(path.join(appDir, 'package.json'), 'utf8'));
const skill = await readFile(path.join(appDir, 'skills/cospace-review/SKILL.md'), 'utf8');
const installerSource = await readFile(path.join(appDir, 'installer/install.cjs'), 'utf8');
await rm(output, { recursive: true, force: true });
await mkdir(web, { recursive: true });
await cp(path.join(appDir, 'src/client/index.html'), path.join(web, 'index.html'));
await build({
  entryPoints: [path.join(appDir, 'src/client/main.jsx')],
  outfile: path.join(web, 'app.js'),
  bundle: true,
  format: 'esm',
  platform: 'browser',
  target: 'es2020',
  jsx: 'automatic',
  define: { __COSPACE_BUILD_VERSION__: JSON.stringify(manifest.version), __COSPACE_DEBUG_BUILD__: process.env.COSPACE_DEBUG_BUILD === '1' ? 'true' : 'false' },
  minify: true,
  loader: { '.css': 'css', '.svg': 'dataurl', '.png': 'dataurl' },
});
await build({
  entryPoints: [path.join(appDir, 'src/daemon-entry.js')],
  outfile: path.join(output, 'daemon.cjs'),
  bundle: true,
  packages: 'bundle',
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  sourcemap: false,
});
await build({
  entryPoints: [path.join(root, 'packages/local-runtime/src/mcp-client.js')],
  outfile: path.join(output, 'mcp.cjs'),
  bundle: true,
  packages: 'bundle',
  platform: 'node',
  format: 'cjs',
  target: 'node22',
  sourcemap: false,
  define: { __COSPACE_REVIEW_SKILL__: JSON.stringify(skill) },
});
await build({
  entryPoints: [path.join(appDir, 'src/cli.js')],
  outfile: path.join(output, 'cli.js'),
  bundle: true,
  packages: 'bundle',
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
});
await writeFile(path.join(output, 'install.cjs'), installerSource.replace('/* COSPACE_SKILL_CONTENT */', JSON.stringify(skill)));
await writeFile(path.join(output, 'package.json'), `${JSON.stringify({ name: manifest.name, version: manifest.version, type: 'module', protocolVersion: LOCAL_PROTOCOL_VERSION, dataLayoutVersion: LOCAL_DATA_LAYOUT_VERSION }, null, 2)}\n`);
await cp(path.join(root, 'LICENSE'), path.join(appDir, 'LICENSE'));
console.log(`Built Local Server ${manifest.version} at ${output}`);
