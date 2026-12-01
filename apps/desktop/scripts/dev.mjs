import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rm } from 'node:fs/promises';
import { reconcileRustServiceVersion, resolveDataHome, resolveRuntimeHome } from './rust-runtime-paths.mjs';
import desktop from '../package.json' with { type: 'json' };
import { resolveBuildEnvironment } from './build-environment.mjs';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { env, tauriCli } = await resolveBuildEnvironment();

function run(command, args, options = {}) {
  return spawn(command, args, { cwd: appDir, env, stdio: 'inherit', ...options });
}

const prepare = process.env.npm_execpath
  ? run(process.execPath, [process.env.npm_execpath, 'run', 'prepare:tauri'])
  : run(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'prepare:tauri']);
const prepareCode = await new Promise(resolve => prepare.once('exit', resolve));
if (prepareCode !== 0) process.exit(prepareCode || 1);

// The dev build can change while keeping the product version. Stop any idle
// daemon before replacing that version's cached assets; never touch user data.
const dataHome = resolveDataHome();
const runtimeHome = resolveRuntimeHome({ dataHome });
await reconcileRustServiceVersion({ dataHome, force: true });
await rm(path.join(runtimeHome, 'versions', `${desktop.version}-rust`), { recursive: true, force: true });

const watcher = run(process.execPath, ['scripts/build-webapp.mjs', '--watch']);
const tauri = run(process.execPath, [tauriCli, 'dev', '--config', 'src-tauri/tauri.conf.json']);
let stopping = false;
const stop = () => {
  if (stopping) return;
  stopping = true;
  watcher.kill('SIGTERM');
  tauri.kill('SIGTERM');
};
process.once('SIGINT', stop);
process.once('SIGTERM', stop);
const exitCode = await new Promise(resolve => tauri.once('exit', resolve));
stop();
process.exit(exitCode || 0);
