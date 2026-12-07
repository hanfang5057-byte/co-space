import { spawn } from 'node:child_process';
import { watch, type FSWatcher } from 'node:fs';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');
const extension = path.join(root, 'apps/browser-extension');
const command = process.argv[2] || 'watch';
const ignoredParts = new Set(['node_modules', 'dist', '.git']);
const generated = new Set([
  'background.bundle.js',
  'review.bundle.js',
  'review.bundle.js.map',
  'review.bundle.css',
  'review.bundle.css.map',
]);
const watched = [
  'packages/review-ui/src',
  'packages/diagnostics/src',
  'packages/adapter-contract/src',
  'packages/review-core',
  'packages/storage-indexeddb',
  'packages/transport-mcp',
  'packages/agent-contract',
  'apps/agent-co-space',
  'apps/browser-extension',
];

function shouldRebuild(filename: string): boolean {
  const normalized = filename.replaceAll('\\', '/');
  const parts = normalized.split('/');
  return (
    !parts.some((part: string) => ignoredParts.has(part) || generated.has(part)) &&
    /\.(js|jsx|mjs|ts|tsx|mts|cts|css|html|json|svg|png|webp)$/i.test(normalized)
  );
}

async function runNode(script: string, args: string[] = []): Promise<void> {
  const child = spawn(process.execPath, [script, ...args], {
    cwd: root,
    stdio: 'inherit',
    env: process.env,
  });
  await new Promise<void>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code) =>
      code === 0
        ? resolve()
        : reject(new Error(`${path.relative(root, script)} exited with ${code}`)),
    );
  });
}

async function build() {
  await runNode(path.join(extension, 'scripts/build.mts'));
  await runNode(path.join(extension, 'scripts/package.mts'));
  await runNode(path.join(root, 'apps/agent-co-space/scripts/build.mts'));
  await runNode(path.join(root, 'scripts/configure-workbuddy-browser-mcp.mts'));
  console.log(
    '[dev:browser-extension] extension, Companion, Workbuddy MCP and registered Chrome Host are ready; reload CoSpace and restart its Workbuddy MCP server to load changes.',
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
  const lockPath = path.join(os.tmpdir(), `cospace-browser-extension-dev-${lockId}.lock`);
  await mkdir(os.tmpdir(), { recursive: true });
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

  const watchers: FSWatcher[] = [];
  let stopping = false;
  let running = false;
  let queued = false;
  let warnedAboutUnnamedEvent = false;
  let debounce: NodeJS.Timeout | undefined;
  async function pump() {
    if (running || stopping) return;
    running = true;
    while (queued && !stopping) {
      queued = false;
      try {
        await build();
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
  async function shutdown() {
    if (stopping) return;
    stopping = true;
    clearTimeout(debounce);
    watchers.forEach((item) => item.close());
    while (running) await new Promise((resolve) => setTimeout(resolve, 50));
    await rm(lockPath, { force: true });
    console.log('[dev:browser-extension] watcher stopped.');
  }
  process.once('SIGINT', () => {
    void shutdown();
  });
  process.once('SIGTERM', () => {
    void shutdown();
  });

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
    '[dev:browser-extension] each successful rebuild updates the unpacked extension, Companion build, Workbuddy MCP config and managed Chrome Host; reload CoSpace and restart its Workbuddy MCP server to load changes.',
  );
  console.log(
    '[dev:browser-extension] page diagnostics are in “排障信息”; use chrome://extensions/ → CoSpace → Inspect views → service worker for background runtime errors.',
  );
  queued = true;
  await pump();
  await new Promise<void>((resolve) => {
    const finish = () => resolve();
    process.once('SIGINT', finish);
    process.once('SIGTERM', finish);
  });
  await shutdown();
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
