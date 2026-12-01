import { spawnSync } from 'node:child_process';
import { cp, mkdir } from 'node:fs/promises';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const result = spawnSync('cargo', ['build', '-p', 'cospace-node-binding'], { cwd: root, env: process.env, stdio: 'inherit' });
if (result.error) throw result.error;
if (result.status !== 0) throw new Error(`Rust test binding build failed: ${result.status}`);

const library = process.platform === 'win32'
  ? 'cospace_node_binding.dll'
  : process.platform === 'darwin' ? 'libcospace_node_binding.dylib' : 'libcospace_node_binding.so';
const destination = path.join(root, 'bindings/node/test-native', `${process.platform}-${process.arch}`);
await mkdir(destination, { recursive: true });
await cp(path.join(root, 'target/debug', library), path.join(destination, 'cospace.node'));
