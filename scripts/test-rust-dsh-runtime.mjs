import { spawnSync } from 'node:child_process';
import path from 'node:path';

if (process.platform !== 'darwin' && !process.env.COSPACE_DSH_ELECTRON) {
  throw new Error('Set COSPACE_DSH_ELECTRON to the installed DSH desktop executable');
}
const executable = process.env.COSPACE_DSH_ELECTRON || '/Applications/DeepSeek Harness.app/Contents/MacOS/DeepSeek Harness';
const root = path.resolve(import.meta.dirname, '..');
const env = { ...process.env, ELECTRON_RUN_AS_NODE: '1' };
const version = spawnSync(executable, ['--expose-internals', '-p', 'JSON.stringify({node:process.version,napi:process.versions.napi,arch:process.arch})'], { cwd: root, env, encoding: 'utf8' });
if (version.error) throw version.error;
if (version.status !== 0) throw new Error(version.stderr || 'Could not query DSH runtime');
console.log(`DSH Electron runtime: ${version.stdout.trim()}`);
const test = spawnSync(executable, ['--expose-internals', '--test', 'test/conformance/node-binding.test.js', 'test/conformance/dsh-services.test.js', 'test/conformance/dsh-packaged.test.js'], { cwd: root, env, stdio: 'inherit' });
if (test.error) throw test.error;
process.exitCode = test.status ?? 1;
