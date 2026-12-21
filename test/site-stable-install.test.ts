import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import {
  buildCompanionAssets,
  COMPANION_PLATFORMS,
  COMPANION_SKILL_NAME,
} from '../scripts/build-companion-assets.mts';
import { evaluatePage, focusPage, openTab } from '../scripts/lib/cdp-page.mts';
import { renderStableSite, validateStableSite } from '../scripts/site-install-policy.mts';
import {
  assertDisposableWindowsRehearsal,
  rehearseSiteInstallation,
  verifyBuiltSite,
  verifyPublishedSite,
  verifySiteDownloads,
} from '../scripts/verify-site-install-command.mts';
import { SURFACES } from '../scripts/sync-install-commands.mts';
import { chromeBinary, until } from './support/browser.ts';

const root = path.resolve(import.meta.dirname, '..');

/** Clipboard text on Windows uses CRLF; normalize only that line-ending boundary. */
function normalizeClipboardNewlines(text: string): string {
  return text.replace(/\r\n/gu, '\n');
}

test('clipboard text comparison normalizes only CRLF line endings', () => {
  const expected = 'first line\nsecond line\n  keep spaces\nlast line';
  assert.equal(normalizeClipboardNewlines(expected.replace(/\n/gu, '\r\n')), expected);
  assert.notEqual(normalizeClipboardNewlines('first line\r\nsecond line\r\nlast line'), expected);
  assert.notEqual(
    normalizeClipboardNewlines(expected.replace('second', 'sec0nd').replace(/\n/gu, '\r\n')),
    expected,
  );
  assert.notEqual(
    normalizeClipboardNewlines(expected.replace('  keep', ' keep').replace(/\n/gu, '\r\n')),
    expected,
  );
  assert.notEqual(
    normalizeClipboardNewlines(expected.replace('spaces', 'spaces ').replace(/\n/gu, '\r\n')),
    expected,
  );
});
const siteChrome = process.env.COSPACE_E2E_CHROME || chromeBinary;
interface BuiltSite {
  directory: string;
  version: string;
  html: Record<'zh' | 'en', string>;
}
let fixtureSite: Promise<BuiltSite> | undefined;
let builtSite: Promise<BuiltSite> | undefined;

async function buildFixtureSite(): Promise<string> {
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'cospace-site-fixture-'));
  process.once('exit', () => rmSync(fixture, { recursive: true, force: true }));
  for (const relative of [
    'package.json',
    'tsconfig.json',
    'scripts',
    'apps/site',
    'packages/brand',
    'assets',
    'market',
    'install',
    'release/npm-version.json',
    'release/browser-extension-version.json',
  ]) {
    const destination = path.join(fixture, relative);
    await mkdir(path.dirname(destination), { recursive: true });
    await cp(path.join(root, relative), destination, {
      recursive: true,
      filter: (source) => !['dist', 'downloads'].includes(path.basename(source)),
    });
  }
  await symlink(path.join(root, 'node_modules'), path.join(fixture, 'node_modules'), 'junction');
  const binaries = path.join(fixture, 'fixture-binaries');
  const skills = path.join(fixture, 'fixture-skills');
  const currentPlatform = `${process.platform === 'win32' ? 'windows' : process.platform}-${
    process.arch === 'arm64' ? 'arm64' : 'x64'
  }`;
  for (const { os: name, arch, binary } of COMPANION_PLATFORMS) {
    const directory = path.join(binaries, `${name}-${arch}`);
    await mkdir(directory, { recursive: true });
    const fixtureBinary =
      process.platform !== 'win32' && `${name}-${arch}` === currentPlatform
        ? `#!/bin/sh
if [ "$1" = "--version" ] || [ "$1" = "version" ]; then printf '1.2.3\n'; fi
exit 0
`
        : `fixture binary for ${name}-${arch}`;
    await writeFile(path.join(directory, binary), fixtureBinary);
  }
  await mkdir(path.join(skills, COMPANION_SKILL_NAME), { recursive: true });
  await writeFile(path.join(skills, COMPANION_SKILL_NAME, 'SKILL.md'), '# Fixture skill\n');
  const release = await buildCompanionAssets({
    input: binaries,
    skills,
    output: path.join(fixture, 'apps/site/downloads/browser-companion'),
    version: '1.2.3',
  });
  const marker = JSON.parse(
    await readFile(path.join(fixture, 'release/browser-extension-version.json'), 'utf8'),
  ) as { version: string };
  const extension = path.join(fixture, 'apps/browser-extension/dist');
  await mkdir(path.join(extension, 'unpacked'), { recursive: true });
  await writeFile(
    path.join(extension, 'unpacked/manifest.json'),
    JSON.stringify({ manifest_version: 3, name: 'CoSpace', version: marker.version }),
  );
  await writeFile(path.join(extension, 'cospace-browser-extension.zip'), 'fixture extension zip');
  const keys = generateKeyPairSync('ed25519');
  await writeFile(
    path.join(release.directory, 'manifest.sig'),
    sign(null, await readFile(path.join(release.directory, 'manifest.json')), keys.privateKey),
  );
  const publicKeyHex = keys.publicKey
    .export({ format: 'der', type: 'spki' })
    .subarray(-32)
    .toString('hex');
  process.env.COSPACE_UPDATE_PUBLIC_KEY_HEX = publicKeyHex;
  const build = spawnSync(process.execPath, ['scripts/build-site.mts', '--offline'], {
    cwd: fixture,
    env: {
      ...process.env,
      COSPACE_SITE_COMMIT: 'a'.repeat(40),
      COSPACE_UPDATE_PUBLIC_KEY_HEX: publicKeyHex,
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(build.status, 0, build.stderr || build.stdout);
  return fixture;
}

async function readBuiltSite(directory: string): Promise<BuiltSite> {
  if (!existsSync(path.join(directory, 'index.html')))
    throw new Error('Built site output is missing; run npm run build:site first');
  const html = {
    zh: await readFile(path.join(directory, 'index.html'), 'utf8'),
    en: await readFile(path.join(directory, 'en/index.html'), 'utf8'),
  };
  const version = validateStableSite(html.zh);
  assert.equal(validateStableSite(html.en), version);
  return { directory, version, html };
}

function ensureFixtureSite() {
  fixtureSite ??= (async () => {
    const fixture = await buildFixtureSite();
    return await readBuiltSite(path.join(fixture, 'apps/site/dist'));
  })();
  return fixtureSite;
}

function ensureBuiltSite() {
  builtSite ??= (async () => {
    if (process.env.COSPACE_SITE_BUILT !== '1') return await ensureFixtureSite();
    return await readBuiltSite(path.join(root, 'apps/site/dist'));
  })();
  return builtSite;
}

async function withStaticSite<T>(directory: string, run: (base: string) => Promise<T>): Promise<T> {
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url ?? '/', 'http://127.0.0.1');
      let relative = decodeURIComponent(url.pathname).replace(/^\/+/u, '');
      if (relative === '' || relative.endsWith('/')) relative += 'index.html';
      const target = path.resolve(directory, relative);
      if (!target.startsWith(path.resolve(directory) + path.sep)) throw new Error('outside');
      const data = await readFile(target);
      const extension = path.extname(target);
      response.setHeader(
        'content-type',
        extension === '.html'
          ? 'text/html; charset=utf-8'
          : extension === '.js'
            ? 'text/javascript; charset=utf-8'
            : extension === '.css'
              ? 'text/css; charset=utf-8'
              : extension === '.svg'
                ? 'image/svg+xml'
                : 'application/octet-stream',
      );
      response.end(data);
    } catch {
      response.statusCode = 404;
      response.end('not found');
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    return await run(base);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

async function grantClipboardRead(port: number, origin: string): Promise<() => void> {
  const version = (await (await fetch(`http://127.0.0.1:${port}/json/version`)).json()) as {
    webSocketDebuggerUrl?: unknown;
  };
  if (
    typeof version.webSocketDebuggerUrl !== 'string' ||
    !version.webSocketDebuggerUrl.startsWith('ws://127.0.0.1:')
  )
    throw new Error('The browser debugger endpoint is unavailable');
  const socket = new WebSocket(version.webSocketDebuggerUrl);
  await new Promise<void>((resolve, reject) => {
    socket.addEventListener('open', () => resolve(), { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      const handle = (event: MessageEvent) => {
        const message = JSON.parse(event.data) as { id?: unknown; error?: unknown };
        if (message.id !== 1) return;
        socket.removeEventListener('message', handle);
        if (message.error) reject(new Error('Could not grant clipboard permission'));
        else resolve();
      };
      socket.addEventListener('message', handle);
      socket.send(
        JSON.stringify({
          id: 1,
          method: 'Browser.grantPermissions',
          params: { origin, permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'] },
        }),
      );
    });
  } catch (error) {
    socket.close();
    throw error;
  }
  return () => socket.close();
}

test('Pages pins the stable DSH plugin version', async () => {
  const source = await readFile('apps/site/Site.tsx', 'utf8');
  const rendered = renderStableSite(source, '0.2.8');
  assert.equal(validateStableSite(rendered), '0.2.8');
  assert.doesNotMatch(rendered, /agent-co-space/);
  assert.equal(SURFACES.includes('apps/site/index.html'), false);
});

test('Pages rejects prerelease and floating DSH versions', () => {
  const source = '<code>dsh plugin add dsh-plugin-space@0.2.5</code>';
  assert.throws(() => renderStableSite(source, '0.2.8-rc.1'));
  assert.throws(() => validateStableSite(source.replace('0.2.5', 'rc')));
});

test('the build resolves the published version by default', async () => {
  const build = await readFile('scripts/build-site.mts', 'utf8');
  assert.match(build, /async function resolveDshVersion/u);
  assert.match(build, /npmLatest\('dsh-plugin-space'\)/u);
  // The old flow only consulted npm when `--registry-latest` was passed, which
  // let a plain deploy publish the stale checked-in literal.
  assert.doesNotMatch(build, /useRegistryLatest/u);
});

test('the site publishes paired Chinese and English pages', async () => {
  const [zh, en] = await Promise.all([
    readFile('apps/site/index.html', 'utf8'),
    readFile('apps/site/en.html', 'utf8'),
  ]);
  assert.match(zh, /<html lang="zh-CN">/u);
  assert.match(en, /<html lang="en">/u);
  assert.match(zh, /hreflang="en" href="https:\/\/cospace\.hakov\.cn\/en\/"/u);
  assert.match(en, /hreflang="zh-CN" href="https:\/\/cospace\.hakov\.cn\/"/u);
  assert.match(zh, /extension-workbench-zh\.png/u);
  assert.match(en, /extension-workbench-en\.png/u);
  assert.doesNotMatch(`${zh}${en}`, /preview-desktop/u);
});

test('built site release record binds commit, scripts, extension and Companion versions', async (t) => {
  const { directory } = await ensureFixtureSite();
  const copy = await mkdtemp(path.join(os.tmpdir(), 'cospace-site-verify-'));
  t.after(() => rm(copy, { recursive: true, force: true }));
  await cp(directory, copy, { recursive: true });
  const recordPath = path.join(copy, 'site-release.json');
  const record = JSON.parse(await readFile(recordPath, 'utf8')) as {
    sourceCommit: string;
    installers: Record<string, string>;
  };
  assert.equal(record.sourceCommit, 'a'.repeat(40));
  await verifyBuiltSite(copy);

  const script = path.join(copy, 'install/install.sh');
  const original = await readFile(script, 'utf8');
  await writeFile(script, `${original}\n# changed without rebuilding the record\n`);
  await assert.rejects(
    verifyBuiltSite(copy),
    /site-release\.json\.installers\.install\/install\.sh digest/,
  );

  const stalePins = original.replaceAll('1.2.3|cospace-companion-', '1.2.2|cospace-companion-');
  assert.notEqual(stalePins, original);
  await writeFile(script, stalePins);
  record.installers['install/install.sh'] = createHash('sha256').update(stalePins).digest('hex');
  await writeFile(recordPath, JSON.stringify(record, null, 2));
  await assert.rejects(verifyBuiltSite(copy), /install\.sh pins do not match.*1\.2\.3/);

  const broken = JSON.parse(await readFile(recordPath, 'utf8')) as { sourceCommit: string };
  broken.sourceCommit = 'not-a-commit';
  await writeFile(recordPath, JSON.stringify(broken, null, 2));
  await assert.rejects(verifyBuiltSite(copy), /sourceCommit must be a full lowercase commit SHA/);
});

test('published site verification locates cache mix and passes after rollback', async (t) => {
  const { directory, version } = await ensureFixtureSite();
  const served = await mkdtemp(path.join(os.tmpdir(), 'cospace-site-served-'));
  const previous = await mkdtemp(path.join(os.tmpdir(), 'cospace-site-previous-'));
  t.after(async () => {
    await rm(served, { recursive: true, force: true });
    await rm(previous, { recursive: true, force: true });
  });
  await cp(directory, served, { recursive: true });
  await cp(directory, previous, { recursive: true });
  await withStaticSite(served, async (base) => {
    await verifyPublishedSite(base);
    const latest = path.join(served, 'downloads/browser-companion/latest.txt');
    const originalLatest = await readFile(latest, 'utf8');
    await writeFile(latest, '1.2.2\n');
    await assert.rejects(verifyPublishedSite(base), /latest\.txt: must contain only 1\.2\.3/);
    await writeFile(latest, originalLatest);

    const english = path.join(served, 'en/index.html');
    const originalEnglish = await readFile(english, 'utf8');
    assert.ok(originalEnglish.includes(version));
    await writeFile(english, originalEnglish.replaceAll(version, '0.0.1'));
    await assert.rejects(verifyPublishedSite(base), /Published pages disagree on the DSH pin/);
    await writeFile(english, originalEnglish);

    const releasePath = path.join(served, 'site-release.json');
    const releaseText = await readFile(releasePath, 'utf8');
    const release = JSON.parse(releaseText) as {
      companion: unknown;
      extension: unknown;
    };
    for (const component of ['companion', 'extension'] as const) {
      const mismatched = { ...release, [component]: null };
      await writeFile(releasePath, JSON.stringify(mismatched, null, 2));
      await assert.rejects(
        verifyPublishedSite(base),
        new RegExp(`site-release\\.json\\.${component} is null.*advertises`, 'u'),
      );
    }
    await writeFile(releasePath, releaseText);

    const zhPage = path.join(served, 'index.html');
    const enPage = path.join(served, 'en/index.html');
    const originalZh = await readFile(zhPage, 'utf8');
    const originalEn = await readFile(enPage, 'utf8');
    const hideExtension = (html: string) =>
      html.replace(
        /<a\b[^>]*href="[^"]*\/downloads\/browser-extension\/[^"]*"[^>]*>[\s\S]*?<\/a>/u,
        '',
      );
    const zhWithout = hideExtension(originalZh);
    const enWithout = hideExtension(originalEn);
    assert.notEqual(zhWithout, originalZh);
    assert.notEqual(enWithout, originalEn);
    const missingPageRecord = JSON.parse(releaseText) as {
      pages: Record<string, string>;
    };
    missingPageRecord.pages['index.html'] = createHash('sha256').update(zhWithout).digest('hex');
    missingPageRecord.pages['en/index.html'] = createHash('sha256').update(enWithout).digest('hex');
    await writeFile(zhPage, zhWithout);
    await writeFile(enPage, enWithout);
    await writeFile(releasePath, JSON.stringify(missingPageRecord, null, 2));
    await assert.rejects(
      verifyPublishedSite(base),
      /site-release\.json\.extension records a release component.*does not advertise/u,
    );
    await writeFile(zhPage, originalZh);
    await writeFile(enPage, originalEn);
    await writeFile(releasePath, releaseText);

    // Rollback serves the complete previous verified snapshot again.
    await rm(served, { recursive: true, force: true });
    await cp(previous, served, { recursive: true });
    await verifyPublishedSite(base);
  });
});

test('built pages reject missing packages and broken download links', async () => {
  const { directory, html } = await ensureBuiltSite();
  for (const page of [html.zh, html.en]) {
    const verified = await verifySiteDownloads(page, directory);
    assert.ok(verified.files.length >= 1);
    if (verified.manifestUrl) {
      assert.ok(verified.files.length >= 5);
      assert.ok(verified.manifestUrl.startsWith('https://cospace.hakov.cn/'));
    }
  }
  assert.deepEqual(await verifySiteDownloads('<p>pending publication</p>', directory), {
    files: [],
  });
  const missing = html.zh.replace(
    /(<a\b[^>]*\bdownload[^>]*\bhref=")([^"]+)"/u,
    (_, prefix: string, href: string) => `${prefix}${href.replace(/[^/]+$/u, 'missing.tar.gz')}"`,
  );
  await assert.rejects(verifySiteDownloads(missing, directory), /missing or empty/u);
  const foreign = html.zh.replace(
    /(<a\b[^>]*\bdownload[^>]*\bhref=")([^"]+)"/u,
    (_, prefix: string, href: string) =>
      `${prefix}${href.replace('https://cospace.hakov.cn', 'https://evil.example')}"`,
  );
  await assert.rejects(verifySiteDownloads(foreign, directory), /unexpected origin/u);
  const withoutManifest = html.zh.includes('<pre>')
    ? html.zh.replace(/<pre>[\s\S]*?<\/pre>/u, '<pre>missing manifest</pre>')
    : html.zh.replace('</body>', '<pre>missing manifest</pre></body>');
  await assert.rejects(
    verifySiteDownloads(withoutManifest, directory),
    /without a version manifest/u,
  );
  const companionWithoutManifest = html.zh
    .replace(/<pre>[\s\S]*?<\/pre>/gu, '')
    .replace(/<p class="version">[\s\S]*?<\/p>/u, '')
    .replace(
      '</body>',
      '<a href="https://cospace.hakov.cn/downloads/browser-companion/1.2.3/cospace-companion-linux-x64.tar.gz" download>archive</a></body>',
    );
  await assert.rejects(
    verifySiteDownloads(companionWithoutManifest, directory),
    /without a version manifest/u,
  );
});

async function withSiteBrowser(base: string, run: (port: number) => Promise<void>): Promise<void> {
  if (!siteChrome) throw new Error('A Chromium executable is unavailable');
  const profile = await mkdtemp(path.join(os.tmpdir(), 'cospace-site-browser-'));
  const chrome = spawn(
    siteChrome,
    [
      '--headless=new',
      '--no-first-run',
      '--no-default-browser-check',
      '--use-mock-keychain',
      '--password-store=basic',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      'about:blank',
    ],
    { stdio: 'ignore' },
  );
  let releasePermission: (() => void) | undefined;
  try {
    const port = await until(
      async () => (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0],
      'Chrome did not start',
      400,
    );
    releasePermission = await grantClipboardRead(Number(port), base);
    await run(Number(port));
  } finally {
    releasePermission?.();
    chrome.kill('SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 100));
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

test(
  'built site copies bilingual commands and downloads real assets in Chromium',
  {
    skip: siteChrome
      ? false
      : 'Set COSPACE_E2E_CHROME or CHROME_BIN to Chrome or Chromium to verify the built site',
    timeout: 120_000,
  },
  async () => {
    if (!siteChrome) throw new Error('A Chromium executable is unavailable');
    const { directory, version } = await ensureBuiltSite();
    await withStaticSite(directory, async (base) => {
      await withSiteBrowser(base, async (browserPort) => {
        const port = String(browserPort);
        const expectedCommand = `dsh plugin add dsh-plugin-space@${version}`;
        for (const language of ['zh', 'en'] as const) {
          const pageUrl = language === 'zh' ? `${base}/` : `${base}/en/`;
          const debuggerUrl = await openTab(Number(port), pageUrl);
          const releaseFocus = await focusPage(debuggerUrl);
          const evaluate = (expression: string) => evaluatePage({ debuggerUrl }, expression);
          try {
            await until(
              async () =>
                (await evaluate(
                  'String(document.readyState === "complete" && Boolean(document.querySelector(".command .copy")))',
                )) === 'true',
              'built site did not hydrate',
            );
            await new Promise((resolve) => setTimeout(resolve, 300));
            const labels =
              language === 'zh'
                ? { copy: '复制', copied: '已复制', failed: '请手动复制' }
                : { copy: 'Copy', copied: 'Copied', failed: 'Copy manually' };
            const commandText = await evaluate(
              'document.querySelector(".command code").textContent.replace(/\\s+/g," ").trim()',
            );
            assert.equal(commandText, expectedCommand);
            assert.notEqual(commandText.slice(1), expectedCommand);
            assert.equal(
              await evaluate('document.querySelector(".command .copy").textContent'),
              labels.copy,
            );
            await evaluate(`
            window.__originalWriteText = navigator.clipboard.writeText.bind(navigator.clipboard);
            Object.defineProperty(navigator.clipboard, 'writeText', {
              configurable: true,
              value: () => Promise.reject(new Error('clipboard denied')),
            });
            "stubbed"
          `);
            await evaluate('document.querySelector(".command .copy").click(); "clicked"');
            await until(
              async () =>
                (await evaluate('document.querySelector(".command .copy").textContent')) ===
                labels.failed,
              `${language} clipboard denial did not show a retryable failure`,
            );
            assert.equal(
              await evaluate('String(document.querySelector(".command .copy").disabled)'),
              'false',
            );
            await evaluate(`
            Object.defineProperty(navigator.clipboard, 'writeText', {
              configurable: true,
              value: window.__originalWriteText,
            });
            "restored"
          `);
            await evaluate('document.querySelector(".command .copy").click(); "clicked"');
            const copied = await until(async () => {
              const text = normalizeClipboardNewlines(
                await evaluate('navigator.clipboard.readText()'),
              );
              return text === expectedCommand ? text : undefined;
            }, `${language} command copy did not match the released version`);
            assert.equal(copied, expectedCommand);
            assert.equal(
              await evaluate('document.querySelector(".command .copy").textContent'),
              labels.copied,
            );

            const manifestHref = await evaluate('document.querySelector(".version a")?.href ?? ""');
            const instruction = await evaluate(
              'document.querySelector(".guide pre")?.textContent ?? ""',
            );
            let manifest: { assets: { os: string; arch: string; file: string }[] } | undefined;
            const hasManifest = Boolean(manifestHref);
            if (hasManifest) {
              assert.match(
                manifestHref,
                /^https:\/\/cospace\.hakov\.cn\/downloads\/browser-companion\/[^/]+\/manifest\.json$/u,
              );
              assert.ok(
                instruction.includes(manifestHref),
                `${language} instruction misses the domain`,
              );
              const manifestPath = path.join(
                directory,
                decodeURIComponent(new URL(manifestHref).pathname),
              );
              manifest = JSON.parse(await readFile(manifestPath, 'utf8')) as typeof manifest;
              const labelsByOs: Record<string, string> = {
                darwin: 'macOS',
                linux: 'Linux',
                windows: 'Windows',
              };
              for (const asset of manifest!.assets)
                assert.ok(
                  instruction.includes(
                    `- ${labelsByOs[asset.os] ?? asset.os} ${asset.arch}: ${asset.file}`,
                  ),
                  `${language} instruction misses ${asset.file}`,
                );
              await evaluate('document.querySelector(".guide .copy").click(); "clicked"');
              await until(
                async () =>
                  (await evaluate('document.querySelector(".guide .copy").textContent')) ===
                  labels.copied,
                `${language} instruction copy did not succeed`,
              );
              assert.equal(
                normalizeClipboardNewlines(await evaluate('navigator.clipboard.readText()')),
                instruction,
              );
            }

            const links = JSON.parse(
              await evaluate(`
              JSON.stringify([...document.querySelectorAll('a[download]')].map((anchor) => ({
                href: anchor.href,
                text: anchor.textContent ?? '',
                extension: anchor.classList.contains('download-btn'),
              })))
            `),
            ) as { href: string; text: string; extension: boolean }[];
            assert.ok(links.length >= (manifest?.assets.length ?? 1));
            assert.ok(
              links.some((link) => link.extension),
              'built release site misses extension download',
            );
            for (const link of links) {
              const url = new URL(link.href);
              assert.equal(url.origin, 'https://cospace.hakov.cn');
              const response = await fetch(`${base}${url.pathname}`);
              assert.equal(response.status, 200, link.href);
              const bytes = Buffer.from(await response.arrayBuffer());
              assert.ok(bytes.length > 0, link.href);
              const digest = createHash('sha256').update(bytes).digest('hex');
              const displayed = /sha256\s+([0-9a-f]{12})/u.exec(link.text)?.[1];
              if (displayed) assert.equal(digest.slice(0, 12), displayed, link.href);
              assert.deepEqual(
                bytes,
                await readFile(path.join(directory, url.pathname)),
                link.href,
              );
            }
          } finally {
            releaseFocus();
          }
        }
      });
    });
  },
);

test(
  'offline fixture site requires Companion manifest and copies every Agent asset in both languages',
  {
    skip: siteChrome
      ? false
      : 'Set COSPACE_E2E_CHROME or CHROME_BIN to Chrome or Chromium to verify the fixture site',
    timeout: 120_000,
  },
  async () => {
    if (!siteChrome) throw new Error('A Chromium executable is unavailable');
    const { directory } = await ensureFixtureSite();
    await withStaticSite(directory, async (base) => {
      await withSiteBrowser(base, async (port) => {
        for (const language of ['zh', 'en'] as const) {
          const pageUrl = language === 'zh' ? `${base}/` : `${base}/en/`;
          const debuggerUrl = await openTab(port, pageUrl);
          const releaseFocus = await focusPage(debuggerUrl);
          const evaluate = (expression: string) => evaluatePage({ debuggerUrl }, expression);
          try {
            await until(
              async () =>
                (await evaluate(
                  'String(document.readyState === "complete" && Boolean(document.querySelector(".guide pre")) && Boolean(document.querySelector(".guide .copy")))',
                )) === 'true',
              `${language} fixture Companion instructions did not render`,
            );
            await new Promise((resolve) => setTimeout(resolve, 300));
            const manifestHref = await evaluate('document.querySelector(".version a").href');
            assert.equal(
              manifestHref,
              'https://cospace.hakov.cn/downloads/browser-companion/1.2.3/manifest.json',
            );
            const instruction = await evaluate('document.querySelector(".guide pre").textContent');
            assert.ok(instruction.includes(manifestHref), `${language} instruction misses domain`);
            const manifest = JSON.parse(
              await readFile(
                path.join(directory, decodeURIComponent(new URL(manifestHref).pathname)),
                'utf8',
              ),
            ) as {
              assets: { os: string; arch: string; file: string; sha256: string }[];
            };
            assert.ok(manifest.assets.length >= 5);
            const labelsByOs: Record<string, string> = {
              darwin: 'macOS',
              linux: 'Linux',
              windows: 'Windows',
            };
            for (const asset of manifest.assets)
              assert.ok(
                instruction.includes(
                  `- ${labelsByOs[asset.os] ?? asset.os} ${asset.arch}: ${asset.file}`,
                ),
                `${language} instruction misses ${asset.file}`,
              );
            await evaluate('document.querySelector(".guide .copy").click(); "clicked"');
            const copiedLabel = language === 'zh' ? '已复制' : 'Copied';
            await until(
              async () =>
                (await evaluate('document.querySelector(".guide .copy").textContent')) ===
                copiedLabel,
              `${language} Agent instruction copy did not succeed`,
            );
            assert.equal(
              normalizeClipboardNewlines(await evaluate('navigator.clipboard.readText()')),
              instruction,
            );
            const links = JSON.parse(
              await evaluate(`
                JSON.stringify([...document.querySelectorAll('a[download]')].map((anchor) => ({
                  href: anchor.href,
                  text: anchor.textContent ?? '',
                  extension: anchor.classList.contains('download-btn'),
                })))
              `),
            ) as { href: string; text: string; extension: boolean }[];
            assert.equal(links.filter((link) => link.extension).length, 1);
            for (const asset of manifest.assets) {
              const link = links.find((item) =>
                new URL(item.href).pathname.endsWith(`/${asset.file}`),
              );
              assert.ok(link, `${language} page does not link ${asset.file}`);
              const url = new URL(link.href);
              assert.equal(url.origin, 'https://cospace.hakov.cn');
              const response = await fetch(`${base}${url.pathname}`);
              assert.equal(response.status, 200, link.href);
              const bytes = Buffer.from(await response.arrayBuffer());
              const digest = createHash('sha256').update(bytes).digest('hex');
              assert.equal(digest, asset.sha256, `${language} ${asset.file} checksum`);
              assert.equal(
                /sha256\s+([0-9a-f]{12})/u.exec(link.text)?.[1],
                digest.slice(0, 12),
                `${language} ${asset.file} displayed checksum`,
              );
              assert.deepEqual(
                bytes,
                await readFile(path.join(directory, url.pathname)),
                `${language} ${asset.file} served bytes`,
              );
            }
          } finally {
            releaseFocus();
          }
        }
      });
    });
  },
);

test(
  'built site scripts install the fixture candidate in isolation and reject bad version, missing files and bad digests',
  {
    skip: process.platform === 'win32' && 'POSIX fixture rehearsal',
    timeout: 60_000,
  },
  async (t) => {
    const { directory } = await ensureFixtureSite();
    const copy = await mkdtemp(path.join(os.tmpdir(), 'cospace-site-rehearse-'));
    t.after(() => rm(copy, { recursive: true, force: true }));
    await cp(directory, copy, { recursive: true });
    const result = await rehearseSiteInstallation(copy);
    assert.equal(result.version, '1.2.3');
    assert.deepEqual(result.blocked, ['missing', 'bad-digest', 'version-mismatch']);
  },
);

test('Windows installer rehearsal requires a disposable runner or explicit disposable account', () => {
  assert.doesNotThrow(() => assertDisposableWindowsRehearsal('darwin', {}));
  assert.doesNotThrow(() => assertDisposableWindowsRehearsal('linux', {}));
  assert.throws(
    () => assertDisposableWindowsRehearsal('win32', {}),
    /Windows site install rehearsal.*disposable/iu,
  );
  assert.throws(
    () =>
      assertDisposableWindowsRehearsal('win32', {
        GITHUB_ACTIONS: 'true',
        RUNNER_ENVIRONMENT: 'self-hosted',
      }),
    /disposable/iu,
  );
  assert.doesNotThrow(() =>
    assertDisposableWindowsRehearsal('win32', {
      GITHUB_ACTIONS: 'true',
      RUNNER_ENVIRONMENT: 'github-hosted',
    }),
  );
  assert.doesNotThrow(() =>
    assertDisposableWindowsRehearsal('win32', {
      COSPACE_REHEARSAL_DISPOSABLE_WINDOWS: '1',
    }),
  );
});
