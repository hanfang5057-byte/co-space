import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  injectLiveReload,
  parseDevSiteOptions,
  shouldRebuildSite,
  startDevSiteServer,
} from '../scripts/dev-site.mts';

test('dev:site exposes a package script', async () => {
  const manifest = JSON.parse(
    await readFile(path.join(import.meta.dirname, '..', 'package.json'), 'utf8'),
  ) as { scripts?: Record<string, string> };
  assert.equal(manifest.scripts?.['dev:site'], 'node scripts/dev-site.mts');
});

test('dev:site builds without depending on local Companion downloads', async () => {
  const script = await readFile(
    path.join(import.meta.dirname, '..', 'scripts', 'dev-site.mts'),
    'utf8',
  );
  assert.match(script, /--skip-companion-downloads/u);
});

test('dev:site parses host and port options', () => {
  assert.deepEqual(parseDevSiteOptions([]), {
    kind: 'run',
    options: { host: '127.0.0.1', port: 4173 },
  });
  assert.deepEqual(parseDevSiteOptions(['--port', '5000']), {
    kind: 'run',
    options: { host: '127.0.0.1', port: 5000 },
  });
  assert.deepEqual(parseDevSiteOptions(['--port=0', '--host', 'localhost']), {
    kind: 'run',
    options: { host: 'localhost', port: 0 },
  });
  assert.equal(parseDevSiteOptions(['--help']).kind, 'help');
  assert.equal(parseDevSiteOptions(['-h']).kind, 'help');
});

test('dev:site rejects unusable options', () => {
  for (const argv of [
    ['--port'],
    ['--port', ''],
    ['--port', 'abc'],
    ['--port', '70000'],
    ['--port', '-1'],
    ['--port', '1', '--port', '2'],
    ['--host'],
    ['--host', ''],
    ['--host', 'bad host'],
    ['--unknown'],
    ['extra'],
  ]) {
    assert.equal(parseDevSiteOptions(argv).kind, 'error', JSON.stringify(argv));
  }
});

test('dev:site watches only site build inputs', () => {
  for (const file of [
    'apps/site/Site.tsx',
    'apps/site/styles.css',
    'apps/site/index.html',
    'apps/site/fonts/noto-serif-sc-700-900.woff2',
    'apps/site/downloads/browser-companion/latest.txt',
    'assets/extension-workbench-zh.png',
    'install/install.sh',
    'packages/brand/metadata.json',
    'release/npm-version.json',
    'scripts/build-site.mts',
    'scripts\\build-site.mts',
  ]) {
    assert.equal(shouldRebuildSite(file), true, file);
  }
  for (const file of [
    '',
    'apps/site',
    'apps/site/dist/index.html',
    'apps/site/node_modules/pkg/index.js',
    'apps/site/.DS_Store',
    'apps/site/README.md',
    'scripts/verify-dsh-package.mts',
    'test/site-dev.test.ts',
  ]) {
    assert.equal(shouldRebuildSite(file), false, file);
  }
});

test('dev:site injects its live reload client into HTML', () => {
  const injected = injectLiveReload('<html><body><h1>Hi</h1></body></html>');
  assert.match(injected, /\/__dev_site\/events/u);
  assert.match(injected, /location\.reload/u);
  assert.ok(injected.indexOf('/__dev_site/events') < injected.indexOf('</body>'));
  assert.equal(injectLiveReload('<main>fragment</main>').includes('/__dev_site/events'), true);
});

test('dev:site serves built pages, assets and blocks traversal', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cospace-dev-site-'));
  const directory = path.join(root, 'dist');
  await mkdir(path.join(directory, 'en'), { recursive: true });
  await mkdir(path.join(directory, 'assets'), { recursive: true });
  await writeFile(
    path.join(directory, 'index.html'),
    '<!doctype html><html><body><h1>中文首页</h1></body></html>',
  );
  await writeFile(
    path.join(directory, 'en/index.html'),
    '<!doctype html><html><body><h1>English</h1></body></html>',
  );
  await writeFile(path.join(directory, 'styles.css'), 'body { color: red; }');
  await writeFile(
    path.join(directory, 'assets/icon.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg"/>',
  );
  await writeFile(path.join(root, 'secret.txt'), 'secret');
  const server = await startDevSiteServer({ directory, host: '127.0.0.1', port: 0 });
  t.after(async () => {
    await server.close();
    await rm(root, { recursive: true, force: true });
  });

  const home = await fetch(server.url);
  assert.equal(home.status, 200);
  assert.match(home.headers.get('content-type') ?? '', /^text\/html/u);
  const html = await home.text();
  assert.match(html, /中文首页/u);
  assert.match(html, /\/__dev_site\/events/u);

  const english = await fetch(new URL('en/', server.url));
  assert.equal(english.status, 200);
  assert.match(await english.text(), /English/u);

  const css = await fetch(new URL('styles.css', server.url));
  assert.equal(css.status, 200);
  assert.match(css.headers.get('content-type') ?? '', /^text\/css/u);
  assert.equal(await css.text(), 'body { color: red; }');

  const svg = await fetch(new URL('assets/icon.svg', server.url));
  assert.equal(svg.status, 200);
  assert.match(svg.headers.get('content-type') ?? '', /^image\/svg\+xml/u);

  const directoryRedirect = await fetch(new URL('en', server.url), { redirect: 'manual' });
  assert.equal(directoryRedirect.status, 308);
  assert.equal(directoryRedirect.headers.get('location'), '/en/');

  assert.equal((await fetch(new URL('missing.html', server.url))).status, 404);
  assert.equal((await fetch(`${server.url}%2e%2e%2fsecret.txt`)).status, 404);

  const events = await fetch(new URL('__dev_site/events', server.url));
  assert.equal(events.status, 200);
  assert.match(events.headers.get('content-type') ?? '', /^text\/event-stream/u);
  const reader = events.body?.getReader();
  assert.ok(reader);
  const first = await reader.read();
  assert.match(new TextDecoder().decode(first.value), /retry:/u);
  await reader.cancel();
});

async function createDevSiteFixture(
  t: TestContext,
): Promise<{ fixture: string; releaseSentinel: string }> {
  const root = path.resolve(import.meta.dirname, '..');
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'cospace-dev-site-cli-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  for (const relative of [
    'package.json',
    'tsconfig.json',
    'scripts',
    'apps/site',
    'packages/brand',
    'assets',
    'install',
    'release/npm-version.json',
  ]) {
    const destination = path.join(fixture, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await cp(path.join(root, relative), destination, {
      recursive: true,
      filter: (source) => !['dist', 'downloads'].includes(path.basename(source)),
    });
  }
  await symlink(path.join(root, 'node_modules'), path.join(fixture, 'node_modules'), 'junction');
  const releaseDirectory = path.join(fixture, 'apps/site/dist');
  await mkdir(releaseDirectory, { recursive: true });
  const releaseSentinel = path.join(releaseDirectory, 'index.html');
  await writeFile(releaseSentinel, 'release candidate sentinel');
  return { fixture, releaseSentinel };
}

test(
  'dev:site keeps the release directory intact and serves the last successful build across failures',
  { skip: process.platform === 'win32' && 'POSIX fixture CLI', timeout: 60_000 },
  async (t) => {
    const { fixture, releaseSentinel } = await createDevSiteFixture(t);

    const child = spawn(process.execPath, ['scripts/dev-site.mts', '--port', '0'], {
      cwd: fixture,
      env: { ...process.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
    const waitFor = async (pattern: RegExp, timeout = 20_000): Promise<RegExpExecArray> => {
      const deadline = Date.now() + timeout;
      for (;;) {
        const match = pattern.exec(output);
        if (match) return match;
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${pattern}: ${output}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    const fetchPage = async (url: string): Promise<{ status: number; text: string }> => {
      const response = await fetch(url);
      return { status: response.status, text: await response.text() };
    };
    const waitForPage = async (
      url: string,
      needle: RegExp,
      timeout = 20_000,
    ): Promise<{ status: number; text: string }> => {
      const deadline = Date.now() + timeout;
      for (;;) {
        const page = await fetchPage(url);
        if (page.status === 200 && needle.test(page.text)) return page;
        if (Date.now() > deadline)
          throw new Error(`timed out waiting for ${needle} from ${url}: ${page.status}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    try {
      const serving = await waitFor(/Serving (http:\/\/127\.0\.0\.1:\d+\/)/u);
      const base = serving[1];
      assert.ok(base);
      await waitFor(/Built static site/u);
      let page = await waitForPage(base, /两种入口，/u);
      assert.equal(page.status, 200);
      assert.equal(await readFile(releaseSentinel, 'utf8'), 'release candidate sentinel');

      const siteSource = path.join(fixture, 'apps/site/Site.tsx');
      const original = await readFile(siteSource, 'utf8');
      await writeFile(siteSource, `${original}\nconst broken = ;\n`);
      await waitFor(/Build failed/u);
      page = await fetchPage(base);
      assert.equal(page.status, 200);
      assert.match(page.text, /两种入口，/u);

      const copySource = path.join(fixture, 'apps/site/copy.tsx');
      const originalCopy = await readFile(copySource, 'utf8');
      await writeFile(siteSource, original);
      output = '';
      await writeFile(copySource, originalCopy.replace('跳到安装', '跳到安装 fixed-preview'));
      const fixed = await waitFor(/Built static site/u, 20_000);
      assert.ok(fixed);
      const updated = await waitForPage(base, /fixed-preview/u);
      assert.equal(updated.status, 200);
      assert.equal(await readFile(releaseSentinel, 'utf8'), 'release candidate sentinel');
    } finally {
      child.kill('SIGINT');
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once('close', () => resolve());
      });
    }
    assert.equal(await readFile(releaseSentinel, 'utf8'), 'release candidate sentinel');
  },
);

test(
  'dev:site terminates in-flight builds and cleans up on SIGTERM',
  { skip: process.platform === 'win32' && 'POSIX fixture CLI', timeout: 90_000 },
  async (t) => {
    const { fixture, releaseSentinel } = await createDevSiteFixture(t);
    const buildScript = path.join(fixture, 'scripts/build-site.mts');
    const realBuildScript = path.join(fixture, 'scripts/build-site.real.mts');
    await rename(buildScript, realBuildScript);
    await writeFile(
      buildScript,
      `import { spawn } from 'node:child_process';
import { existsSync, writeFileSync } from 'node:fs';
import path from 'node:path';
const marker = process.env.COSPACE_SLOW_BUILD_MARKER;
if (marker && existsSync(marker)) {
  writeFileSync(process.env.COSPACE_BUILD_PID_FILE, String(process.pid));
  setInterval(() => {}, 1000);
} else {
  const child = spawn(
    process.execPath,
    [path.join(import.meta.dirname, 'build-site.real.mts'), ...process.argv.slice(2)],
    { stdio: 'inherit' },
  );
  child.on('exit', (code) => process.exit(code ?? 1));
}
`,
    );
    const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'cospace-dev-site-cleanup-'));
    t.after(() => rm(tempRoot, { recursive: true, force: true }));
    const marker = path.join(tempRoot, 'slow.marker');
    const pidFile = path.join(tempRoot, 'build.pid');

    const waitFor = async <T>(
      probe: () => Promise<T | undefined> | T | undefined,
      label: string,
      timeout = 20_000,
    ): Promise<T> => {
      const deadline = Date.now() + timeout;
      for (;;) {
        const value = await Promise.resolve()
          .then(probe)
          .catch(() => undefined);
        if (value !== undefined) return value;
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    };
    const waitForBuildPid = () =>
      waitFor(async () => {
        const text = await readFile(pidFile, 'utf8').catch(() => '');
        const pid = Number(text.trim());
        return Number.isInteger(pid) && pid > 0 ? pid : undefined;
      }, 'slow build pid');

    const runCase = async (mode: 'startup' | 'rebuild'): Promise<void> => {
      await rm(pidFile, { force: true });
      if (mode === 'startup') await writeFile(marker, 'slow\n');
      else await rm(marker, { force: true });
      const child = spawn(process.execPath, ['scripts/dev-site.mts', '--port', '0'], {
        cwd: fixture,
        env: {
          ...process.env,
          TMPDIR: tempRoot,
          COSPACE_SLOW_BUILD_MARKER: marker,
          COSPACE_BUILD_PID_FILE: pidFile,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      child.stdout.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
      child.stderr.setEncoding('utf8').on('data', (chunk: string) => (output += chunk));
      const waitOutput = async (pattern: RegExp): Promise<RegExpExecArray> =>
        waitFor(() => pattern.exec(output) ?? undefined, `${pattern}: ${output}`);
      try {
        const serving = await waitOutput(/Serving (http:\/\/127\.0\.0\.1:\d+\/)/u);
        const base = serving[1];
        assert.ok(base);
        if (mode === 'startup') {
          await waitForBuildPid();
        } else {
          await waitOutput(/Built static site/u);
          await waitFor(async () => {
            const response = await fetch(base);
            return response.status === 200 ? true : undefined;
          }, 'initial preview page');
          await writeFile(marker, 'slow\n');
          const copyPath = path.join(fixture, 'apps/site/copy.tsx');
          const original = await readFile(copyPath, 'utf8');
          await writeFile(copyPath, original.replace('跳到安装', '跳到安装 cleanup-test'));
          await waitForBuildPid();
        }
        const buildPid = Number((await readFile(pidFile, 'utf8')).trim());
        child.kill('SIGTERM');
        const exitCode = await new Promise<number | null>((resolve) => {
          if (child.exitCode !== null) resolve(child.exitCode);
          else child.once('close', (code) => resolve(code));
        });
        assert.equal(exitCode, 0);
        await waitFor(() => {
          try {
            process.kill(buildPid, 0);
            return undefined;
          } catch (error: unknown) {
            return error instanceof Error && 'code' in error && error.code === 'ESRCH'
              ? true
              : undefined;
          }
        }, 'build child to exit');
        await waitFor(async () => {
          try {
            await fetch(base);
            return undefined;
          } catch {
            return true;
          }
        }, 'preview port to close');
        const entries = await readdir(tempRoot);
        assert.equal(
          entries.some((name) => name.startsWith('cospace-dev-site-')),
          false,
          'preview temp directory was not removed',
        );
        assert.equal(await readFile(releaseSentinel, 'utf8'), 'release candidate sentinel');
      } finally {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        await new Promise<void>((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) resolve();
          else child.once('close', () => resolve());
        });
      }
    };

    await runCase('startup');
    await runCase('rebuild');
  },
);
