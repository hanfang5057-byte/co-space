import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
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
