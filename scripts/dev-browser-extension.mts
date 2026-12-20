import { spawn } from 'node:child_process';
import { watch, type FSWatcher } from 'node:fs';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import {
  clearActiveExtensionDevHome,
  extensionDevTempDirectory,
  refreshExtensionDevSession,
  startExtensionDevSession,
  stopExtensionDevSession,
  writeActiveExtensionDevHome,
} from './lib/browser-extension-dev-session.mts';
import {
  extensionIdFromManifest,
  registerDebugHostInBrowserProfiles,
  unregisterDebugHostInBrowserProfiles,
} from './lib/browser-extension-dev-host.mts';
import { DEBUG_NATIVE_HOST_NAME } from '../apps/agent-co-space/native-host-config.ts';
const root = path.resolve(import.meta.dirname, '..');
const extension = path.join(root, 'apps/browser-extension');
const command = process.argv[2] || 'watch';
const ignoredParts = new Set(['node_modules', 'dist', '.git']);
const watched = [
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

function shouldRebuild(filename: string): boolean {
  const normalized = filename.replaceAll('\\', '/');
  const parts = normalized.split('/');
  return (
    !parts.some((part: string) => ignoredParts.has(part)) &&
    /\.(js|jsx|mjs|ts|tsx|mts|cts|css|html|json|svg|png|webp)$/i.test(normalized)
  );
}

async function runCommand(executable: string, args: string[] = []): Promise<void> {
  const child = spawn(executable, args, {
    cwd: root,
    stdio: 'inherit',
    env: process.env,
  });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`${executable} ${args.join(' ')} exited with ${code}`)),
    );
  });
}

async function runNode(script: string, args: string[] = []): Promise<void> {
  await runCommand(process.execPath, [script, ...args]);
}

async function runNodeCapture(script: string, args: string[] = []): Promise<string> {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'inherit'],
    env: process.env,
  });
  let output = '';
  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk: string) => {
    output += chunk;
    process.stdout.write(chunk);
  });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`${script} exited with ${code}`)),
    );
  });
  return output;
}

interface BuildHooks {
  onConfigured?: (home: string) => Promise<void>;
  isStopping?: () => boolean;
}

let configured = false;

async function build(hooks: BuildHooks = {}) {
  const stopped = () => hooks.isStopping?.() === true;
  await runNode(path.join(extension, 'scripts/build.mts'), ['--debug']);
  if (stopped()) return;
  await runCommand('npm', ['run', 'build:companion']);
  if (stopped()) return;
  if (!configured) {
    const output = await runNodeCapture(
      path.join(root, 'scripts/configure-workbuddy-browser-mcp.mts'),
    );
    if (stopped()) return;
    const home = output.trim().split(/\r?\n/).filter(Boolean).at(-1);
    if (!home) throw new Error('Development setup did not report its isolated HOME.');
    if (hooks.onConfigured) await hooks.onConfigured(home);
    configured = true;
  }
  console.log(
    '[dev:browser-extension] Reload the debug extension in your browser and restart its test MCP server.',
  );
}

async function check() {
  const child = spawn(
    process.execPath,
    [
      '--test',
      'test/browser-diagnostics-surface.test.ts',
      'test/document-change-sync-surfaces.test.ts',
      'test/markdown-review.test.ts',
      'test/service-state.test.ts',
    ],
    { cwd: root, stdio: 'inherit', env: process.env },
  );
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`targeted tests exited with ${code}`)),
    );
  });
  await build();
}

async function watchAndBuild() {
  const lockId = createHash('sha256').update(root).digest('hex').slice(0, 16);
  const tempDirectory = extensionDevTempDirectory();
  const lockPath = path.join(tempDirectory, `cospace-browser-extension-dev-${lockId}.lock`);
  await mkdir(tempDirectory, { recursive: true });
  let lock: Awaited<ReturnType<typeof open>> | undefined;
  try {
    lock = await open(lockPath, 'wx', 0o600);
  } catch (error: unknown) {
    if (!(error instanceof Error) || !('code' in error) || error.code !== 'EEXIST') throw error;
    const pid = Number((await readFile(lockPath, 'utf8')).trim());
    if (!Number.isInteger(pid) || pid <= 0)
      throw new Error(`Invalid extension dev lock: ${lockPath}`);
    try {
      process.kill(pid, 0);
      throw new Error(`Browser extension watcher is already running (PID ${pid}).`);
    } catch (checkError: unknown) {
      if (!(checkError instanceof Error) || !('code' in checkError) || checkError.code !== 'ESRCH')
        throw checkError;
    }
    await rm(lockPath, { force: true });
    lock = await open(lockPath, 'wx', 0o600);
  }
  await lock.writeFile(`${process.pid}\n`);
  await lock.close();
  await clearActiveExtensionDevHome(root).catch(() => {});

  const session = await startExtensionDevSession(root, process.pid);
  const heartbeat = setInterval(() => {
    void refreshExtensionDevSession(session).catch(() => {});
  }, 1000);
  const watchers: FSWatcher[] = [];
  let watchHome: string | undefined;
  let stopping = false;
  let running = false;
  let queued = false;
  let warnedAboutUnnamedEvent = false;
  let debounce: NodeJS.Timeout | undefined;
  let shutdownPromise: Promise<void> | undefined;
  async function prepareWatchHost(home: string) {
    const manifest = JSON.parse(
      await readFile(path.join(extension, 'manifest.json'), 'utf8'),
    ) as unknown;
    const extensionId = extensionIdFromManifest(manifest);
    watchHome = home;
    const registered = await registerDebugHostInBrowserProfiles(home, extensionId);
    await writeActiveExtensionDevHome(root, session, home);
    console.log(
      `[dev:browser-extension] debug Host ${DEBUG_NATIVE_HOST_NAME} registered in ${registered.length} browser profile(s); release Host registrations are untouched.`,
    );
  }
  async function pump() {
    if (running || stopping) return;
    running = true;
    while (queued && !stopping) {
      queued = false;
      try {
        await build({ onConfigured: prepareWatchHost, isStopping: () => stopping });
      } catch (error: unknown) {
        console.error(
          `[dev:browser-extension] ${error instanceof Error ? error.message : 'unexpected build failure'}; waiting for another change.`,
        );
      }
    }
    running = false;
  }
  function changed(relative: string | null) {
    if (stopping) return;
    // Rebuilding on an unnamed event can loop forever: builds write generated
    // files under watched roots, and some platforms report those with no name.
    if (!relative) {
      if (!warnedAboutUnnamedEvent) {
        warnedAboutUnnamedEvent = true;
        console.warn(
          '[dev:browser-extension] ignoring a file change without a filename; run `node scripts/dev-browser-extension.mts build` if a source edit was missed.',
        );
      }
      return;
    }
    if (!shouldRebuild(relative)) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      console.log(`[dev:browser-extension] changed ${relative}`);
      queued = true;
      void pump();
    }, 180);
  }
  function shutdown(): Promise<void> {
    shutdownPromise ??= (async () => {
      stopping = true;
      clearTimeout(debounce);
      if (heartbeat) clearInterval(heartbeat);
      watchers.forEach((item) => item.close());
      while (running) await new Promise((resolve) => setTimeout(resolve, 50));
      await stopExtensionDevSession(session).catch(() => {});
      if (watchHome) {
        await unregisterDebugHostInBrowserProfiles(watchHome).catch(() => {});
        await clearActiveExtensionDevHome(root).catch(() => {});
        console.log('[dev:browser-extension] debug Host registration removed.');
      }
      console.log('[dev:browser-extension] debug session closed; debug Hosts are no longer valid.');
      await rm(lockPath, { force: true });
      console.log('[dev:browser-extension] watcher stopped.');
    })();
    return shutdownPromise;
  }
  let resolveStop: (() => void) | undefined;
  const stopRequested = new Promise<void>((resolve) => {
    resolveStop = resolve;
  });
  const requestStop = () => resolveStop?.();
  process.once('SIGINT', requestStop);
  process.once('SIGTERM', requestStop);

  try {
    for (const relative of watched) {
      const watcher = watch(path.join(root, relative), { recursive: true }, (_event, filename) => {
        changed(
          filename ? path.posix.join(relative, filename.toString().replaceAll('\\', '/')) : null,
        );
      });
      watcher.on('error', (error: Error) =>
        console.error(`[dev:browser-extension] watcher error: ${error.message}`),
      );
      watchers.push(watcher);
    }
    console.log(`[dev:browser-extension] watching ${watched.join(', ')}`);
    console.log(
      '[dev:browser-extension] each successful rebuild updates apps/browser-extension/dist/dev-unpacked (debug build) and the Companion build; reload the unpacked extension and restart its Workbuddy MCP server to load changes.',
    );
    console.log(
      `[dev:browser-extension] the debug build connects only to ${DEBUG_NATIVE_HOST_NAME}; load dist/dev-unpacked in your browser.`,
    );
    console.log(
      '[dev:browser-extension] debug Host and MCP processes stay valid only while this command runs; stop it to invalidate them.',
    );
    console.log(
      '[dev:browser-extension] page diagnostics are in “排障信息”; use chrome://extensions/ → CoSpace → Inspect views → service worker for background runtime errors.',
    );
    queued = true;
    void pump();
    await stopRequested;
  } finally {
    process.off('SIGINT', requestStop);
    process.off('SIGTERM', requestStop);
    await shutdown();
  }
}

try {
  if (command === 'build') await build();
  else if (command === 'check') await check();
  else if (command === 'watch') await watchAndBuild();
  else throw new Error('Usage: node scripts/dev-browser-extension.mts [watch|build|check]');
} catch (error: unknown) {
  console.error(
    `[dev:browser-extension] ${error instanceof Error ? error.message : 'unexpected failure'}`,
  );
  process.exitCode = 1;
}
