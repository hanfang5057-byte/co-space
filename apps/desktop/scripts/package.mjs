import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveBuildEnvironment } from './build-environment.mjs';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(appDir, '../..');

try {
  const { env } = await resolveBuildEnvironment();
  const npmCli = process.env.npm_execpath;
  if (!npmCli) throw new Error('Run this script through `npm run package --workspace @cospace/desktop`.');

  run(process.execPath, [npmCli, 'run', 'prepare:tauri', '--workspace', '@cospace/desktop'], env);
  run(process.execPath, [path.join(appDir, 'scripts/build-tauri.mjs')], env);
  run(process.execPath, [path.join(appDir, 'scripts/package-release.mjs')], env);
} catch (error) {
  console.error(`Desktop packaging failed: ${error.message}`);
  process.exitCode = 1;
}

function run(command, args, env) {
  const result = spawnSync(command, args, { cwd: repoRoot, env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
