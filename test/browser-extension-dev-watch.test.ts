import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import {
  browserHostLocations,
  DEBUG_NATIVE_HOST_MANIFEST,
} from '../scripts/lib/browser-extension-dev-host.mts';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  extensionDevActiveHomePath,
  extensionDevSessionPath,
  extensionDevHomePath,
  extensionDevLockPath,
} from '../scripts/lib/browser-extension-dev-session.mts';

const WATCHED_DIRECTORIES = [
  'packages/review-ui/src',
  'packages/diagnostics/src',
  'packages/adapter-contract/src',
  'packages/review-core',
  'packages/storage-indexeddb',
  'packages/transport-mcp',
  'packages/agent-contract',
  'apps/cospace-companion',
  'apps/browser-extension',
];

async function waitForFile(
  file: string,
  timeoutMs: number,
  diagnostics: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await readFile(file);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  throw new Error(`Timed out waiting for ${file}\n${diagnostics()}`);
}

async function waitForOutput(
  read: () => string,
  expected: string,
  timeoutMs: number,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (read().includes(expected)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for output: ${expected}\n${read()}`);
}

test(
  'watcher cleans up and exits after one SIGTERM during the first build',
  { skip: process.platform === 'win32', timeout: 30_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cospace-watch-test-')));
    t.after(() => rm(root, { recursive: true, force: true }));
    for (const directory of WATCHED_DIRECTORIES)
      await mkdir(path.join(root, directory), { recursive: true });
    await mkdir(path.join(root, 'scripts/lib'), { recursive: true });
    await mkdir(path.join(root, 'apps/browser-extension/scripts'), { recursive: true });
    await copyFile(
      'scripts/dev-browser-extension.mts',
      path.join(root, 'scripts/dev-browser-extension.mts'),
    );
    for (const helper of ['browser-extension-dev-session.mts', 'browser-extension-dev-host.mts'])
      await copyFile(`scripts/lib/${helper}`, path.join(root, 'scripts/lib', helper));
    await symlink(
      path.resolve('apps/browser-extension/native-host-config.ts'),
      path.join(root, 'apps/browser-extension/native-host-config.ts'),
    );

    const started = path.join(root, 'build-started');
    await writeFile(
      path.join(root, 'apps/browser-extension/scripts/build.mts'),
      `import { writeFile } from 'node:fs/promises';
await writeFile(process.env.COSPACE_WATCH_BUILD_STARTED, 'started');
await new Promise((resolve) => setTimeout(resolve, 500));
`,
    );
    const lockPath = extensionDevLockPath(root);
    const sessionPath = extensionDevSessionPath(root);
    const activeHomePath = extensionDevActiveHomePath(root);

    let output = '';
    const child = spawn(
      process.execPath,
      [path.join(root, 'scripts/dev-browser-extension.mts'), 'watch'],
      {
        cwd: root,
        env: {
          ...process.env,
          COSPACE_WATCH_BUILD_STARTED: started,
          TMPDIR: '/var/folders/aa/bbbbbbbbbbbbbbbbbbbb/T',
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => (output += chunk));
    child.stderr?.on('data', (chunk: string) => (output += chunk));
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.once('exit', (code, signal) => resolve({ code, signal })),
    );

    await waitForFile(started, 5_000, () => output);
    assert.ok(await readFile(sessionPath, 'utf8'), 'the watcher publishes its dev session');
    child.kill('SIGTERM');
    let exitTimer: NodeJS.Timeout | undefined;
    const result = await Promise.race([
      exit,
      new Promise<never>((_, reject) => {
        exitTimer = setTimeout(() => reject(new Error(`Watcher did not exit\n${output}`)), 5_000);
      }),
    ]).finally(() => globalThis.clearTimeout(exitTimer));
    assert.deepEqual(result, { code: 0, signal: null }, output);
    await assert.rejects(readFile(lockPath, 'utf8'));
    await assert.rejects(readFile(sessionPath, 'utf8'));
    await assert.rejects(readFile(activeHomePath, 'utf8'));
  },
);

test(
  'watcher publishes readiness only after Host registration succeeds',
  { skip: process.platform === 'win32', timeout: 30_000 },
  async (t) => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'cospace-watch-ready-')));
    const userHome = await mkdtemp(path.join(os.tmpdir(), 'cospace-watch-home-'));
    const devHome = extensionDevHomePath(root);
    t.after(() => rm(root, { recursive: true, force: true }));
    t.after(() => rm(userHome, { recursive: true, force: true }));
    t.after(() => rm(devHome, { recursive: true, force: true }));
    for (const directory of WATCHED_DIRECTORIES)
      await mkdir(path.join(root, directory), { recursive: true });
    await rm(path.join(root, 'packages/agent-contract'), { recursive: true, force: true });
    await symlink(
      path.resolve('packages/agent-contract'),
      path.join(root, 'packages/agent-contract'),
    );
    await symlink(
      path.resolve('apps/browser-extension/native-host-config.ts'),
      path.join(root, 'apps/browser-extension/native-host-config.ts'),
    );
    await mkdir(path.join(root, 'scripts/lib'), { recursive: true });
    await mkdir(path.join(root, 'apps/browser-extension/scripts'), { recursive: true });
    for (const script of ['dev-browser-extension.mts', 'configure-workbuddy-browser-mcp.mts'])
      await copyFile(`scripts/${script}`, path.join(root, 'scripts', script));
    for (const helper of [
      'browser-extension-dev-session.mts',
      'browser-extension-dev-host.mts',
      'browser-extension-dev-agent-mcp.mts',
    ])
      await copyFile(`scripts/lib/${helper}`, path.join(root, 'scripts/lib', helper));
    await symlink(path.resolve('node_modules'), path.join(root, 'node_modules'));
    await copyFile(
      'apps/browser-extension/manifest.json',
      path.join(root, 'apps/browser-extension/manifest.json'),
    );
    await mkdir(path.join(root, 'apps/cospace-companion/target/release'), { recursive: true });
    await symlink(
      process.execPath,
      path.join(root, 'apps/cospace-companion/target/release/cospace-companion'),
    );
    await writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: 'watch-fixture',
        private: true,
        scripts: { 'build:companion': 'node -e "process.exit(0)"' },
      }),
    );

    const started = path.join(root, 'build-started');
    const release = path.join(root, 'build-release');
    await writeFile(
      path.join(root, 'apps/browser-extension/scripts/build.mts'),
      `import { access, writeFile } from 'node:fs/promises';
await writeFile(process.env.COSPACE_WATCH_BUILD_STARTED, 'started');
for (;;) {
  try {
    await access(process.env.COSPACE_WATCH_BUILD_RELEASE);
    break;
  } catch {
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
`,
    );

    const config = path.join(userHome, '.workbuddy/mcp.json');
    const initial = '{"mcpServers":{"cospace":{"args":["custom"]}}}';
    await mkdir(path.dirname(config), { recursive: true });
    await writeFile(config, initial);
    const env = {
      ...process.env,
      HOME: userHome,
      XDG_CONFIG_HOME: path.join(userHome, '.config'),
      COSPACE_WATCH_BUILD_STARTED: started,
      COSPACE_WATCH_BUILD_RELEASE: release,
    };
    const [browser] = browserHostLocations(process.platform, env, userHome);
    assert.ok(browser);
    await mkdir(browser.root, { recursive: true });
    await writeFile(browser.directory, 'blocked');
    let output = '';
    const child = spawn(
      process.execPath,
      [path.join(root, 'scripts/dev-browser-extension.mts'), 'watch'],
      { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => (output += chunk));
    child.stderr?.on('data', (chunk: string) => (output += chunk));
    t.after(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    });
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.once('exit', (code, signal) => resolve({ code, signal })),
    );
    const runWorkbuddy = () =>
      spawnSync(
        process.execPath,
        [path.join(root, 'scripts/configure-workbuddy-browser-mcp.mts'), '--workbuddy'],
        { encoding: 'utf8', env },
      );
    const activeHomePath = extensionDevActiveHomePath(root);

    await waitForFile(started, 5_000, () => output);
    // First build is still running: no ready record, personal config unchanged.
    assert.notEqual(runWorkbuddy().status, 0);
    assert.equal(await readFile(config, 'utf8'), initial);

    await writeFile(release, 'go');
    await waitForOutput(() => output, 'waiting for another change', 10_000);
    await assert.rejects(readFile(activeHomePath, 'utf8'));
    // Host registration failed: readiness stays unpublished and config untouched.
    assert.notEqual(runWorkbuddy().status, 0);
    assert.equal(await readFile(config, 'utf8'), initial);

    // Repair the profile and retry in the same watcher session.
    await rm(browser.directory);
    await writeFile(path.join(root, 'apps/browser-extension/retry.ts'), '');
    await waitForFile(activeHomePath, 10_000, () => output);
    const manifest = path.join(browser.directory, DEBUG_NATIVE_HOST_MANIFEST);
    const registered = JSON.parse(await readFile(manifest, 'utf8')) as { path: string };
    assert.equal(registered.path, path.join(devHome, 'companion'));
    const configured = runWorkbuddy();
    assert.equal(configured.status, 0, configured.stderr);
    const saved = JSON.parse(await readFile(config, 'utf8')) as {
      mcpServers: Record<string, { command: string }>;
    };
    assert.equal(saved.mcpServers['cospace-browser-test']?.command, registered.path);

    child.kill('SIGTERM');
    assert.deepEqual(await exit, { code: 0, signal: null }, output);
    for (const file of [manifest, activeHomePath, extensionDevSessionPath(root)])
      await assert.rejects(readFile(file), { code: 'ENOENT' });
    const restored = spawnSync(
      process.execPath,
      [path.join(root, 'scripts/configure-workbuddy-browser-mcp.mts'), '--restore'],
      { encoding: 'utf8', env },
    );
    assert.equal(restored.status, 0, restored.stderr);
    assert.notEqual(runWorkbuddy().status, 0);
    assert.equal(await readFile(config, 'utf8'), initial);
  },
);
