import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_CO_SPACE_VERSION } from '../version.ts';

if (process.platform !== 'win32') throw new Error('This acceptance check must run on Windows.');

const temporaryRoot = await mkdtemp(path.join(os.tmpdir(), 'cospace-native-host-acceptance-'));
const homeDirectory = path.join(temporaryRoot, 'home');
const localAppData = path.join(temporaryRoot, 'local-app-data');
await Promise.all([
  mkdir(homeDirectory, { recursive: true }),
  mkdir(localAppData, { recursive: true }),
]);
process.env.USERPROFILE = homeDirectory;
process.env.HOME = homeDirectory;
process.env.LOCALAPPDATA = localAppData;

const { setupAgent } = await import('../installer/setup.ts');
const { uninstallCoSpace } = await import('../installer/uninstall.ts');
const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const extensionId = 'abcdefghijklmnopabcdefghijklmnop';
let acceptancePassed = false;

try {
  const setup = await setupAgent(packageRoot, 'codex', extensionId);
  const config = await readFile(setup.mcpConfig, 'utf8');
  assert.ok(config.includes(`command = ${JSON.stringify(process.execPath)}`));
  assert.ok(
    config.includes(`${JSON.stringify(path.join(packageRoot, 'dist/cospace-agent-space.mjs'))}`),
  );

  const manifest: unknown = JSON.parse(await readFile(setup.hostManifest, 'utf8'));
  assert.ok(isRecord(manifest) && typeof manifest.path === 'string');
  const launcherPath = manifest.path;
  assert.equal(
    path.dirname(launcherPath).includes(`${AGENT_CO_SPACE_VERSION}-node-v${process.versions.node}`),
    true,
  );
  const runtimeConfig: unknown = JSON.parse(
    await readFile(path.join(path.dirname(launcherPath), 'runtime-path.json'), 'utf8'),
  );
  assert.ok(isRecord(runtimeConfig));
  assert.equal(runtimeConfig.runtimeExecutable, process.execPath);
  const launch = spawnSync(launcherPath, ['not-a-chrome-extension-origin'], {
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
  assert.equal(launch.error, undefined, launch.error?.message);
  assert.equal(launch.status, 2, launch.stderr);
  acceptancePassed = true;
} finally {
  const uninstall = await uninstallCoSpace(packageRoot);
  await rm(temporaryRoot, { recursive: true, force: true });
  if (acceptancePassed) {
    assert.ok(uninstall.removedMcp.includes('codex'));
    assert.equal(uninstall.hostRemoved, true);
    console.log('Windows Native Host install, launch, and uninstall acceptance passed.');
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
