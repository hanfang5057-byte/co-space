import { build } from 'esbuild';
import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(packageRoot, '../..');
const dist = path.join(packageRoot, 'dist');
await rm(dist, { recursive: true, force: true });
await mkdir(path.join(dist, 'native-host'), { recursive: true });
await build({
  entryPoints: [path.join(repoRoot, 'apps/browser-extension/mcp-entry.mts')],
  outfile: path.join(dist, 'mcp-entry.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  sourcemap: false,
});
await build({
  entryPoints: [path.join(repoRoot, 'apps/browser-extension/native-host/host.mts')],
  outfile: path.join(dist, 'native-host/host.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  sourcemap: false,
});
console.log('Built standalone MCP Companion runtime.');
