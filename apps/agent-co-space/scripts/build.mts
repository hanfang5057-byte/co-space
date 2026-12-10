import { build } from 'esbuild';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { cospaceReviewSkill } from '../../../packages/agent-contract/src/index.ts';
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(packageRoot, '../..');
const dist = path.join(packageRoot, 'dist');
const packageManifest: unknown = JSON.parse(
  await readFile(path.join(packageRoot, 'package.json'), 'utf8'),
);
if (
  !isRecord(packageManifest) ||
  !isRecord(packageManifest.dependencies) ||
  Object.values(packageManifest.dependencies).some((version) => typeof version !== 'string')
)
  throw new TypeError('The Companion package must declare runtime dependencies.');
const externalPackages = Object.keys(packageManifest.dependencies);
await rm(dist, { recursive: true, force: true });
await mkdir(path.join(dist, 'native-host'), { recursive: true });
const skillDirectory = path.join(dist, 'skills/cospace-review');
await mkdir(skillDirectory, { recursive: true });
await writeFile(path.join(skillDirectory, 'SKILL.md'), cospaceReviewSkill());
await build({
  entryPoints: [path.join(repoRoot, 'apps/browser-extension/mcp-entry.mts')],
  outfile: path.join(dist, 'mcp-entry.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: externalPackages,
  sourcemap: false,
});
await build({
  entryPoints: [path.join(packageRoot, 'bin/cospace-agent-space.ts')],
  outfile: path.join(dist, 'cospace-agent-space.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: externalPackages,
  sourcemap: false,
});
await build({
  entryPoints: [path.join(repoRoot, 'apps/browser-extension/native-host/host.mts')],
  outfile: path.join(dist, 'native-host/host.mjs'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  external: externalPackages,
  sourcemap: false,
});
console.log('Built MCP Companion runtime and CLI.');

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
