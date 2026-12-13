import { spawn } from 'node:child_process';
import { watch, type FSWatcher } from 'node:fs';
import { mkdir, open, readFile, rm } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { cospaceReviewSkill } from '../packages/agent-contract/src/index.ts';
import { refreshInstalledSkills } from './dev-skill.mts';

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

async function runCapture(executable: string, args: string[]): Promise<string> {
  const child = spawn(executable, args, { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] });
  const chunks: Buffer[] = [];
  for await (const chunk of child.stdout) chunks.push(Buffer.from(chunk));
  await new Promise<void>((resolve) => child.once('close', () => resolve()));
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Stop every running Companion host so Chrome starts the freshly built one.
 *
 * A Native Messaging host keeps running after the extension rebuilds: the file
 * on disk changes, the process does not. Chrome only spawns a new host when the
 * old port closes, which happens on an extension reload — or here, by ending the
 * stale processes so the next connection is guaranteed to be new code.
 */
async function restartHosts(): Promise<void> {
  try {
    if (process.platform === 'win32') {
      await runCapture('taskkill', ['/F', '/IM', 'cospace-companion.exe']).catch(() => '');
      return;
    }
    const listing = await runCapture('ps', ['-axo', 'pid=,command=']);
    const stale = listing
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.includes('cospace-companion') && line.includes('chrome-extension://'))
      .map((line) => Number.parseInt(line.split(/\s+/)[0] ?? '', 10))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
    for (const pid of stale) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // Already gone, or owned by another user: the next connection still
        // starts a new host, so a failed signal is not fatal.
      }
    }
    if (stale.length > 0)
      console.log(`[dev:browser-extension] stopped ${stale.length} stale host process(es)`);
  } catch {
    // Discovery is best-effort: a rebuild must not fail because ps is missing.
  }
}

async function runNode(script: string, args: string[] = []): Promise<void> {
  await runCommand(process.execPath, [script, ...args]);
}

/**
 * Refresh the skill installed for local Agents.
 *
 * The extension bundles the same generated skill for its own MCP entry, so a rebuilt
 * extension and an installed copy can drift apart. Only a copy that actually changed is
 * reported, and a failure here never fails the build.
 */
async function refreshSkills(): Promise<void> {
  try {
    const agents = await refreshInstalledSkills(cospaceReviewSkill());
    if (agents.length > 0) {
      console.log(`[dev:browser-extension] refreshed the CoSpace skill for ${agents.join(', ')}`);
    }
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'unexpected failure';
    console.warn(`[dev:browser-extension] could not refresh installed skills: ${message}`);
  }
}

async function build() {
  await runNode(path.join(extension, 'scripts/build.mts'));
  await runNode(path.join(extension, 'scripts/package.mts'));
  await runCommand('npm', ['run', 'build:companion']);
  await restartHosts();
  await runNode(path.join(root, 'scripts/configure-workbuddy-browser-mcp.mts'));
  await refreshSkills();
  console.log(
    '[dev:browser-extension] extension, Companion, Workbuddy MCP, installed skills and registered browser Hosts are ready.',
  );
  console.log(
    '[dev:browser-extension] Chrome does not watch this folder: open chrome://extensions and click reload on CoSpace (reopening the popup is not enough), then restart its Workbuddy MCP server.',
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
    '[dev:browser-extension] each successful rebuild updates apps/browser-extension/dist/unpacked, the Companion build, Workbuddy MCP config and managed Chrome Host; reload the unpacked extension and restart its Workbuddy MCP server to load changes.',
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
