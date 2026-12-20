import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  extensionDevActiveHomePath,
  extensionDevSessionPath,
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

test(
  'watcher cleans up and exits after one SIGTERM during the first build',
  { skip: process.platform === 'win32', timeout: 30_000 },
  async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-watch-test-'));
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
    await symlink(path.resolve('apps/agent-co-space'), path.join(root, 'apps/agent-co-space'));

    const started = path.join(root, 'build-started');
    await writeFile(
      path.join(root, 'apps/browser-extension/scripts/build.mts'),
      `import { writeFile } from 'node:fs/promises';
await writeFile(process.env.COSPACE_WATCH_BUILD_STARTED, 'started');
await new Promise((resolve) => setTimeout(resolve, 500));
`,
    );
    const id = createHash('sha256').update(root).digest('hex').slice(0, 16);
    const lockPath = path.join(os.tmpdir(), `cospace-browser-extension-dev-${id}.lock`);
    const sessionPath = extensionDevSessionPath(root);
    const activeHomePath = extensionDevActiveHomePath(root);

    let output = '';
    const child = spawn(
      process.execPath,
      [path.join(root, 'scripts/dev-browser-extension.mts'), 'watch'],
      {
        cwd: root,
        env: { ...process.env, COSPACE_WATCH_BUILD_STARTED: started },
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
