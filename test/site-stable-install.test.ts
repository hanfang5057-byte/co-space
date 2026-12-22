import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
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
} from '../scripts/verify-site-install-command.mts';
import { SURFACES } from '../scripts/sync-install-commands.mts';
import { chromeBinary, until } from './support/browser.ts';

const root = path.resolve(import.meta.dirname, '..');
const siteChrome = process.env.COSPACE_E2E_CHROME || chromeBinary;
interface BuiltSite {
  directory: string;
  version: string;
  html: Record<'zh' | 'en', string>;
}
let fixtureSite: Promise<BuiltSite> | undefined;
let builtSite: Promise<BuiltSite> | undefined;

async function buildFixtureSite(
  options: {
    latestUrl?: string;
    markerVersion?: string;
    npmLatestVersion?: string;
    production?: boolean;
  } = {},
): Promise<string> {
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'cospace-site-fixture-'));
  process.once('exit', () => rmSync(fixture, { recursive: true, force: true }));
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
  if (options.markerVersion !== undefined) {
    await writeFile(
      path.join(fixture, 'release/npm-version.json'),
      `${JSON.stringify({ version: options.markerVersion }, null, 2)}\n`,
    );
  }
  let fakeBin: string | undefined;
  if (options.npmLatestVersion !== undefined) {
    fakeBin = path.join(fixture, 'fake-bin');
    await mkdir(fakeBin, { recursive: true });
    await writeFile(
      path.join(fakeBin, 'npm'),
      `#!/bin/sh\nprintf '${options.npmLatestVersion}\\n'\n`,
    );
    await chmod(path.join(fakeBin, 'npm'), 0o755);
    await writeFile(
      path.join(fakeBin, 'npm.cmd'),
      `@echo off\r\necho ${options.npmLatestVersion}\r\n`,
    );
  }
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
  const build = spawnSync(
    process.execPath,
    [
      'scripts/build-site.mts',
      ...(options.production ? ['--require-companion-downloads'] : ['--offline']),
    ],
    {
      cwd: fixture,
      env: {
        ...process.env,
        ...(fakeBin ? { PATH: `${fakeBin}${path.delimiter}${process.env.PATH ?? ''}` } : {}),
        COSPACE_SITE_COMMIT: 'a'.repeat(40),
        COSPACE_UPDATE_PUBLIC_KEY_HEX: publicKeyHex,
        COSPACE_SITE_DSH_LATEST_URL: options.latestUrl ?? '',
      },
      encoding: 'utf8',
      timeout: 60_000,
    },
  );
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
  assert.equal(SURFACES.includes('apps/site/Site.tsx'), false);
});

test('Pages rejects prerelease and floating DSH versions', () => {
  const source = '<code>dsh plugin add dsh-plugin-space@0.2.5</code>';
  assert.throws(() => renderStableSite(source, '0.2.8-rc.1'));
  assert.throws(() => validateStableSite(source.replace('0.2.5', 'rc')));
});

test('release site builds use published npm latest and offline builds pin the marker', async () => {
  const build = await readFile('scripts/build-site.mts', 'utf8');
  assert.match(build, /async function resolveDshVersion/u);
  assert.match(build, /if \(OFFLINE\)/u);
  assert.match(build, /npmLatest\('dsh-plugin-space'\)/u);
  assert.match(build, /return releaseVersion/u);
  assert.match(build, /__COSPACE_DSH_LATEST_URL__/u);
  assert.doesNotMatch(build, /if \(!REGISTRY_LATEST && \(RELEASE_BUILD \|\| OFFLINE\)\)/u);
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

test('site links the published Chrome Web Store listing in both languages', async () => {
  const { html } = await ensureFixtureSite();
  const storeUrl =
    'https://chromewebstore.google.com/detail/cospace-%C2%B7-ai-document-wor/jockepmekohomfpoeckifgcmigffigak';
  for (const page of Object.values(html)) {
    const anchor = new RegExp(`<a[^>]*href="${storeUrl}"[^>]*>`).exec(page)?.[0];
    assert.ok(anchor, 'Chrome Web Store link is missing');
    assert.match(anchor, /class="btn primary store-btn"/u);
    assert.match(anchor, /target="_blank"/u);
    assert.match(anchor, /rel="noreferrer"/u);
    assert.doesNotMatch(page, /两个商店都在审核中|Both stores are still reviewing/u);
  }
  assert.match(html.zh, /Chrome 应用商店已上架/u);
  assert.match(html.en, /Available on Chrome Web Store/u);
  assert.match(html.zh, /Microsoft Edge 应用商店/u);
  assert.match(html.zh, /审核中/u);
  assert.match(html.en, /Microsoft Edge Add-ons/u);
  assert.match(html.en, /Under review/u);
  assert.doesNotMatch(html.zh, /浏览器插件/u);
});

test('built site release record binds commit, scripts and Companion versions', async (t) => {
  const { directory } = await ensureFixtureSite();
  const copy = await mkdtemp(path.join(os.tmpdir(), 'cospace-site-verify-'));
  t.after(() => rm(copy, { recursive: true, force: true }));
  await cp(directory, copy, { recursive: true });
  const recordPath = path.join(copy, 'site-release.json');
  const record = JSON.parse(await readFile(recordPath, 'utf8')) as {
    sourceCommit: string;
    installers: Record<string, string>;
    extension: unknown;
  };
  assert.equal(record.sourceCommit, 'a'.repeat(40));
  assert.equal(record.extension, null);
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

    // Rollback serves the complete previous verified snapshot again.
    await rm(served, { recursive: true, force: true });
    await cp(previous, served, { recursive: true });
    await verifyPublishedSite(base);
  });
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
  'built site copies bilingual DSH commands and links the extension store and ZIP fallback in Chromium',
  {
    skip: siteChrome
      ? false
      : 'Set COSPACE_E2E_CHROME or CHROME_BIN to Chrome or Chromium to verify the built site',
    timeout: 120_000,
  },
  async () => {
    if (!siteChrome) throw new Error('A Chromium executable is unavailable');
    const { version } = await ensureBuiltSite();
    const expectedZipUrl = 'https://github.com/hanfang5057-byte/co-space/releases';
    await withStaticSite((await ensureBuiltSite()).directory, async (base) => {
      await withSiteBrowser(base, async (browserPort) => {
        const port = String(browserPort);
        const expectedCommand = `dsh plugin add dsh-plugin-space@${version}`;
        const storeUrl =
          'https://chromewebstore.google.com/detail/cospace-%C2%B7-ai-document-wor/jockepmekohomfpoeckifgcmigffigak';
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
              const text = await evaluate('navigator.clipboard.readText()');
              return text === expectedCommand ? text : undefined;
            }, `${language} command copy did not match the released version`);
            assert.equal(copied, expectedCommand);
            assert.equal(
              await evaluate('document.querySelector(".command .copy").textContent'),
              labels.copied,
            );

            const browserCard = JSON.parse(
              await evaluate(`
                JSON.stringify((() => {
                  const card = document.querySelector('#browser-extension');
                  const link = card?.querySelector('.store-btn');
                  const zip = card?.querySelector('.zip-fallback a');
                  if (!card || !link) return null;
                  return {
                    href: link.href,
                    target: link.target,
                    rel: link.rel,
                    text: link.textContent?.trim() ?? '',
                    zipHref: zip?.href ?? '',
                    zipText: zip?.textContent?.trim() ?? '',
                    mark: card.querySelector('.mark')?.textContent ?? '',
                    edge: card.querySelector('.store-row')?.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
                    features: card.querySelectorAll('.features li').length,
                    steps: card.querySelectorAll('.steps, .guide, pre').length,
                  };
                })())
              `),
            ) as {
              href: string;
              target: string;
              rel: string;
              text: string;
              zipHref: string;
              zipText: string;
              mark: string;
              edge: string;
              features: number;
              steps: number;
            } | null;
            assert.ok(
              browserCard,
              `${language} browser extension card is missing the store button`,
            );
            assert.equal(browserCard.href, storeUrl);
            assert.equal(browserCard.target, '_blank');
            assert.equal(browserCard.rel, 'noreferrer');
            assert.equal(browserCard.mark, language === 'zh' ? '浏览器扩展' : 'Browser extension');
            assert.match(
              browserCard.text,
              language === 'zh' ? /从 Chrome 应用商店安装/u : /Install from Chrome Web Store/u,
            );
            assert.equal(browserCard.zipHref, expectedZipUrl);
            assert.match(
              browserCard.zipText,
              language === 'zh'
                ? /在 GitHub Releases 下载 ZIP/u
                : /Download ZIP from GitHub Releases/u,
            );
            assert.match(
              browserCard.edge,
              language === 'zh'
                ? /Microsoft Edge 应用商店.*审核中/u
                : /Microsoft Edge Add-ons.*Under review/u,
            );
            assert.ok(browserCard.features >= 2, `${language} browser card features are missing`);
            assert.equal(browserCard.steps, 0, `${language} browser card still has manual steps`);
          } finally {
            releaseFocus();
          }
        }
      });
    });
  },
);

test(
  'built site carousel switches between three localized screenshots',
  {
    skip: siteChrome
      ? false
      : 'Set COSPACE_E2E_CHROME or CHROME_BIN to Chrome or Chromium to verify the built site',
    timeout: 120_000,
  },
  async () => {
    if (!siteChrome) throw new Error('A Chromium executable is unavailable');
    const { directory } = await ensureBuiltSite();
    await withStaticSite(directory, async (base) => {
      await withSiteBrowser(base, async (browserPort) => {
        for (const language of ['zh', 'en'] as const) {
          const pageUrl = language === 'zh' ? `${base}/` : `${base}/en/`;
          const debuggerUrl = await openTab(browserPort, pageUrl);
          const releaseFocus = await focusPage(debuggerUrl);
          const evaluate = (expression: string) => evaluatePage({ debuggerUrl }, expression);
          const state = () =>
            evaluate(`
              JSON.stringify((() => {
                const figure = document.querySelector('.shot.carousel');
                const image = figure?.querySelector('.carousel-frame img');
                const active = figure?.querySelector('.carousel-dot[aria-current="true"]');
                return {
                  src: image?.getAttribute('src') ?? '',
                  alt: image?.getAttribute('alt') ?? '',
                  caption: figure?.querySelector('.carousel-caption')?.textContent ?? '',
                  count: figure?.querySelector('.carousel-count')?.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
                  dots: figure?.querySelectorAll('.carousel-dot').length ?? 0,
                  active: active ? [...figure.querySelectorAll('.carousel-dot')].indexOf(active) : -1,
                };
              })())
            `);
          try {
            await until(
              async () =>
                (await evaluate('String(Boolean(document.querySelector(".shot.carousel")))')) ===
                'true',
              'built site carousel did not hydrate',
            );
            const first = JSON.parse(await state()) as {
              src: string;
              alt: string;
              caption: string;
              count: string;
              dots: number;
              active: number;
            };
            assert.equal(first.src, `/assets/extension-workbench-${language}.png`);
            assert.ok(first.alt.length > 0);
            assert.equal(first.count, '01 / 03');
            assert.equal(first.dots, 3);
            assert.equal(first.active, 0);
            await evaluate('document.querySelector(".carousel-next").click(); "clicked"');
            await until(async () => {
              const next = JSON.parse(await state()) as { src: string };
              return next.src === `/assets/extension-library-${language}.png` ? true : undefined;
            }, `${language} carousel did not advance to the library screenshot`);
            const second = JSON.parse(await state()) as {
              caption: string;
              count: string;
              active: number;
            };
            assert.notEqual(second.caption, first.caption);
            assert.equal(second.count, '02 / 03');
            assert.equal(second.active, 1);
            await evaluate('document.querySelector(".carousel-next").click(); "clicked"');
            await until(async () => {
              const next = JSON.parse(await state()) as { src: string };
              return next.src === `/assets/extension-backup-${language}.png` ? true : undefined;
            }, `${language} carousel did not advance to the backup screenshot`);
            await evaluate('document.querySelector(".carousel-next").click(); "clicked"');
            await until(async () => {
              const next = JSON.parse(await state()) as { src: string };
              return next.src === `/assets/extension-workbench-${language}.png` ? true : undefined;
            }, `${language} carousel did not wrap around`);
            await evaluate('document.querySelector(".carousel-prev").click(); "clicked"');
            await until(async () => {
              const next = JSON.parse(await state()) as { src: string };
              return next.src === `/assets/extension-backup-${language}.png` ? true : undefined;
            }, `${language} carousel previous did not wrap around`);
          } finally {
            releaseFocus();
          }
        }
      });
    });
  },
);

test(
  'built site resolves the latest stable DSH version from the registry at runtime',
  {
    skip: siteChrome
      ? false
      : 'Set COSPACE_E2E_CHROME or CHROME_BIN to Chrome or Chromium to verify the built site',
    timeout: 120_000,
  },
  async () => {
    if (!siteChrome) throw new Error('A Chromium executable is unavailable');
    const registry = createServer((_request, response) => {
      response.writeHead(200, {
        'content-type': 'application/json',
        'access-control-allow-origin': '*',
      });
      response.end(JSON.stringify({ version: '0.9.9' }));
    });
    await new Promise<void>((resolve) => registry.listen(0, '127.0.0.1', resolve));
    const registryUrl = `http://127.0.0.1:${(registry.address() as AddressInfo).port}/latest`;
    const previousPublicKey = process.env.COSPACE_UPDATE_PUBLIC_KEY_HEX;
    let fixture: string | undefined;
    try {
      fixture = await buildFixtureSite({ latestUrl: registryUrl });
      const { directory } = await readBuiltSite(path.join(fixture, 'apps/site/dist'));
      await withStaticSite(directory, async (base) => {
        await withSiteBrowser(base, async (browserPort) => {
          const debuggerUrl = await openTab(browserPort, `${base}/`);
          const releaseFocus = await focusPage(debuggerUrl);
          const evaluate = (expression: string) => evaluatePage({ debuggerUrl }, expression);
          try {
            const command = await until(async () => {
              const text = await evaluate(
                'document.querySelector(".command code")?.textContent.replace(/\\s+/g," ").trim() ?? ""',
              );
              return text === 'dsh plugin add dsh-plugin-space@0.9.9' ? text : undefined;
            }, 'built site did not refresh the DSH version from the registry');
            assert.equal(command, 'dsh plugin add dsh-plugin-space@0.9.9');
            await evaluate('document.querySelector(".command .copy").click(); "clicked"');
            const copied = await until(async () => {
              const text = await evaluate('navigator.clipboard.readText()');
              return text === command ? text : undefined;
            }, 'runtime DSH version was not copied');
            assert.equal(copied, command);
          } finally {
            releaseFocus();
          }
        });
      });
    } finally {
      if (previousPublicKey === undefined) delete process.env.COSPACE_UPDATE_PUBLIC_KEY_HEX;
      else process.env.COSPACE_UPDATE_PUBLIC_KEY_HEX = previousPublicKey;
      registry.closeAllConnections();
      await new Promise<void>((resolve) => registry.close(() => resolve()));
      if (fixture) await rm(fixture, { recursive: true, force: true });
    }
  },
);

test(
  'production build keeps a published fallback when the marker is ahead and the registry is unreachable',
  {
    skip: siteChrome
      ? false
      : 'Set COSPACE_E2E_CHROME or CHROME_BIN to Chrome or Chromium to verify the built site',
    timeout: 120_000,
  },
  async () => {
    if (!siteChrome) throw new Error('A Chromium executable is unavailable');
    const previousPublicKey = process.env.COSPACE_UPDATE_PUBLIC_KEY_HEX;
    let fixture: string | undefined;
    try {
      fixture = await buildFixtureSite({
        production: true,
        markerVersion: '9.9.9',
        npmLatestVersion: '8.8.8',
        latestUrl: 'http://127.0.0.1:1/latest',
      });
      const { directory, version, html } = await readBuiltSite(
        path.join(fixture, 'apps/site/dist'),
      );
      assert.equal(version, '8.8.8');
      for (const page of Object.values(html)) {
        assert.match(page, /dsh-plugin-space@8\.8\.8/u);
        assert.doesNotMatch(page, /dsh-plugin-space@9\.9\.9/u);
      }
      await withStaticSite(directory, async (base) => {
        await withSiteBrowser(base, async (browserPort) => {
          for (const language of ['zh', 'en'] as const) {
            const debuggerUrl = await openTab(
              browserPort,
              language === 'zh' ? `${base}/` : `${base}/en/`,
            );
            const releaseFocus = await focusPage(debuggerUrl);
            const evaluate = (expression: string) => evaluatePage({ debuggerUrl }, expression);
            try {
              const command = await until(async () => {
                const text = await evaluate(
                  'document.querySelector(".command code")?.textContent.replace(/\\s+/g," ").trim() ?? ""',
                );
                return text === 'dsh plugin add dsh-plugin-space@8.8.8' ? text : undefined;
              }, `${language} did not keep the published fallback`);
              await evaluate('document.querySelector(".command .copy").click(); "clicked"');
              const copied = await until(async () => {
                const text = await evaluate('navigator.clipboard.readText()');
                return text === command ? text : undefined;
              }, `${language} did not copy the published fallback`);
              assert.equal(copied, command);
            } finally {
              releaseFocus();
            }
          }
        });
      });
    } finally {
      if (previousPublicKey === undefined) delete process.env.COSPACE_UPDATE_PUBLIC_KEY_HEX;
      else process.env.COSPACE_UPDATE_PUBLIC_KEY_HEX = previousPublicKey;
      if (fixture) await rm(fixture, { recursive: true, force: true });
    }
  },
);

test('offline fixture site keeps published downloads without rendering manual install steps', async () => {
  const { directory, html } = await ensureFixtureSite();
  for (const page of Object.values(html)) {
    assert.doesNotMatch(page, /<pre>/u);
    assert.doesNotMatch(page, /downloads\/browser-(?:companion|extension)/u);
    assert.doesNotMatch(page, /class="[^"]*(?:guide|downloads|store-link)[^"]*"/u);
    assert.ok(page.includes('href="https://github.com/hanfang5057-byte/co-space/releases"'));
  }
  assert.equal(
    existsSync(path.join(directory, 'downloads/browser-extension')),
    false,
    'the site no longer publishes the extension archive',
  );
  const manifest = JSON.parse(
    await readFile(path.join(directory, 'downloads/browser-companion/1.2.3/manifest.json'), 'utf8'),
  ) as { assets?: unknown[] };
  assert.ok((manifest.assets?.length ?? 0) >= 5);
  for (const name of [
    'extension-workbench-zh.png',
    'extension-workbench-en.png',
    'extension-library-zh.png',
    'extension-library-en.png',
    'extension-backup-zh.png',
    'extension-backup-en.png',
  ]) {
    assert.equal(existsSync(path.join(directory, 'assets', name)), true, name);
  }
});

test('ZIP fallback links public Releases without publishing an extension archive on the site', async () => {
  const { directory, html } = await ensureFixtureSite();
  for (const [language, page] of Object.entries(html)) {
    assert.ok(page.includes('href="https://github.com/hanfang5057-byte/co-space/releases"'));
    assert.doesNotMatch(page, /releases\/download/u);
    assert.match(
      page,
      language === 'zh' ? /在 GitHub Releases 下载 ZIP/u : /Download ZIP from GitHub Releases/u,
    );
  }
  assert.equal(existsSync(path.join(directory, 'downloads/browser-extension')), false);
});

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
