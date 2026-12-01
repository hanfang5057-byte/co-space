import { cp, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const appDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
if (Number(process.versions.node.split('.')[0]) < 24) throw new Error('Desktop packaging requires Node.js 24 or later');
const tauri = path.join(appDir, 'src-tauri');
const resources = path.join(tauri, 'resources');
const binaries = path.join(tauri, 'binaries');
const target = {
  darwin: { arm64: 'aarch64-apple-darwin' },
  win32: { arm64: 'aarch64-pc-windows-msvc', x64: 'x86_64-pc-windows-msvc' },
  linux: { arm64: 'aarch64-unknown-linux-gnu', x64: 'x86_64-unknown-linux-gnu' },
}[process.platform]?.[process.arch];
if (!target) throw new Error(`Unsupported desktop build target: ${process.platform}-${process.arch}`);

await rm(resources, { recursive: true, force: true });
await rm(binaries, { recursive: true, force: true });
await mkdir(path.join(resources, 'desktop'), { recursive: true });
await mkdir(path.join(resources, 'desktop/runtime'), { recursive: true });
await mkdir(binaries, { recursive: true });

await cp(path.join(appDir, 'src/agent/skill'), path.join(resources, 'desktop/skill'), { recursive: true });
await cp(path.join(appDir, 'build/runtime'), path.join(resources, 'desktop/runtime'), { recursive: true });
console.log(`Prepared Tauri resources for ${target}`);
