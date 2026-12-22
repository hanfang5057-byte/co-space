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
import { connect, evaluatePage, focusPage, openTab } from '../scripts/lib/cdp-page.mts';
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
    assert.match(anchor, /class="[^"]*\bstore-btn\b[^"]*"/u);
    assert.match(anchor, /target="_blank"/u);
    assert.match(anchor, /rel="noreferrer"/u);
    assert.doesNotMatch(page, /两个商店都在审核中|Both stores are still reviewing/u);
  }
  assert.match(html.zh, /Chrome 已上架/u);
  assert.match(html.en, /Available on Chrome/u);
  assert.match(html.zh, /Microsoft Edge 应用商店/u);
  assert.match(html.zh, /审核中/u);
  assert.match(html.en, /Microsoft Edge Add-ons/u);
  assert.match(html.en, /Under review/u);
  assert.doesNotMatch(html.zh, /浏览器插件/u);
});

test('built site leads with both install paths and the existing brand logo', async () => {
  const { html } = await ensureFixtureSite();
  for (const page of Object.values(html)) {
    assert.match(page, /<img[^>]+src="\/assets\/cospace-icon\.svg"/u);
    assert.match(page, /<a(?=[^>]*href="#dsh")(?=[^>]*class="[^"]*button--paper)[^>]*>/u);
    assert.match(
      page,
      /<a(?=[^>]*href="#browser-extension")(?=[^>]*class="[^"]*button--outline-light)[^>]*>/u,
    );
    assert.doesNotMatch(page, /class="[^"]*carousel/u);
  }
  assert.match(
    html.zh,
    /<h1[^>]*class="hero__title"[^>]*>[\s\S]*?AI 起草，[\s\S]*?定稿[\s\S]*?<\/h1>/u,
  );
  assert.match(html.zh, /两种入口，[\s\S]*?同一种掌控。/u);
  assert.match(
    html.en,
    /<h1[^>]*class="hero__title"[^>]*>[\s\S]*?AI drafts,[\s\S]*?<em[^>]*>decide<\/em>/u,
  );
  assert.match(html.zh, /<title>CoSpace — AI 起草，你来定稿。<\/title>/u);
  assert.match(html.en, /<title>CoSpace — AI drafts, you decide\.<\/title>/u);
});

test('built site self-hosts its display and body fonts', async () => {
  const { directory, html } = await ensureFixtureSite();
  for (const font of [
    'noto-serif-sc-700-900.woff2',
    'noto-sans-sc-400-600.woff2',
    'jetbrains-mono-400-700.woff2',
  ]) {
    assert.equal(existsSync(path.join(directory, 'fonts', font)), true, font);
  }
  for (const page of Object.values(html)) {
    assert.match(
      page,
      /<link[^>]+rel="preload"[^>]+href="\/fonts\/noto-serif-sc-700-900\.woff2"[^>]*>/u,
    );
    assert.match(
      page,
      /<link[^>]+rel="preload"[^>]+href="\/fonts\/noto-sans-sc-400-600\.woff2"[^>]*>/u,
    );
  }
});

test('bundled font coverage includes every published site character', async () => {
  const coverage = JSON.parse(
    await readFile(path.join(root, 'apps/site/fonts/coverage.json'), 'utf8'),
  ) as { serif: string; sans: string; mono: string; ui: string };
  const source = (
    await Promise.all([
      readFile(path.join(root, 'apps/site/copy.tsx'), 'utf8'),
      readFile(path.join(root, 'apps/site/Site.tsx'), 'utf8'),
    ])
  ).join('\n');
  const required = new Set(
    [...source].filter((character) => !['\r', '\n', '\t'].includes(character)),
  );
  required.add('\u00a0');
  for (const character of required) {
    assert.equal(
      coverage.serif.includes(character),
      true,
      `serif subset is missing ${JSON.stringify(character)}`,
    );
    assert.equal(
      coverage.sans.includes(character),
      true,
      `sans subset is missing ${JSON.stringify(character)}`,
    );
    if ((character.codePointAt(0) ?? 0) < 128)
      assert.equal(
        coverage.mono.includes(character),
        true,
        `mono subset is missing ${JSON.stringify(character)}`,
      );
  }
  for (const character of 'CoSpace') {
    assert.equal(coverage.ui.includes(character), true, `ui subset is missing ${character}`);
  }
});

test('built site states the privacy boundary without overpromising', async () => {
  const { directory, html } = await ensureFixtureSite();
  const plain = (source: string) => source.replace(/<[^>]+>/gu, ' ').replace(/\s+/gu, ' ');
  const zh = plain(html.zh);
  const en = plain(html.en);
  assert.match(zh, /无需 CoSpace 账号/u);
  assert.doesNotMatch(zh, /无需账号/u);
  assert.match(zh, /评论不会自动发送给助手/u);
  assert.match(zh, /第三方 AI 服务也可能按其条款处理这些内容/u);
  assert.doesNotMatch(zh, /只有你在评论里明确选择发送给助手/u);
  assert.doesNotMatch(zh, /也不经过云端/u);
  assert.match(en, /No CoSpace account/u);
  assert.doesNotMatch(en, /\bNo account\b/u);
  assert.match(en, /Comments are not sent to the assistant automatically/u);
  assert.match(en, /third-party AI service may process that content under its own terms/u);
  assert.doesNotMatch(en, /Only after you explicitly choose to send a comment/u);

  const privacy = plain(
    await readFile(path.join(directory, 'privacy/browser-extension/index.html'), 'utf8'),
  );
  assert.match(privacy, /评论不会自动发送给助手/u);
  assert.match(privacy, /第三方 AI 服务也可能按其条款处理这些内容/u);
  assert.match(privacy, /Comments are not sent to an assistant automatically/u);
  assert.match(privacy, /third-party AI service may process that content under its own terms/u);
  assert.match(privacy, /2026 年 12 月 22 日/u);
  assert.match(privacy, /December 22, 2026/u);
  assert.doesNotMatch(privacy, /评论只在你明确要求后才发送给 AI/u);
  assert.doesNotMatch(privacy, /does not require an account/u);
});

test('built site includes the next step for each install path', async () => {
  const { html } = await ensureFixtureSite();
  const plain = (source: string) => source.replace(/<[^>]+>/gu, ' ').replace(/\s+/gu, ' ');
  assert.match(plain(html.zh), /在 DSH 左侧 Plugins → Add plugin 粘贴命令/u);
  assert.match(plain(html.zh), /安装后在扩展弹窗按指引连接本机 Companion/u);
  assert.match(plain(html.en), /open Plugins → Add plugin in DSH/u);
  assert.match(plain(html.en), /follow the extension popup to connect the local Companion/u);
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

type PageConnection = Awaited<ReturnType<typeof connect>>;

async function evaluateOn(connection: PageConnection, expression: string): Promise<string> {
  const response = await connection.command(
    'Runtime.evaluate',
    { expression, returnByValue: true, awaitPromise: true },
    3000,
  );
  const result = response.result as { value?: unknown } | undefined;
  if (typeof result?.value !== 'string') throw new Error('Browser page did not return text');
  return result.value;
}

async function setViewport(connection: PageConnection, width: number, height = 900): Promise<void> {
  await connection.command('Emulation.setDeviceMetricsOverride', {
    width,
    height,
    screenWidth: width,
    screenHeight: height,
    deviceScaleFactor: 1,
    mobile: false,
  });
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
                    mark: card.querySelector('.mark')?.textContent?.replace(/\\s+/g, ' ').trim() ?? '',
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
            assert.equal(browserCard.mark, 'BROWSER EXTENSION / 02');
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

test('built site shows the localized workbench screenshot without the retired carousel', async () => {
  const { html } = await ensureFixtureSite();
  for (const language of ['zh', 'en'] as const) {
    const page = html[language];
    assert.match(
      page,
      new RegExp(
        `<figure[^>]*class="[^"]*product-shot[^"]*"[^>]*>[\\s\\S]*?<img[^>]*src="/assets/extension-workbench-${language}\\.png"`,
      ),
    );
    assert.match(page, /<img[^>]*width="1280"[^>]*height="800"/u);
    assert.match(page, /loading="lazy"/u);
    assert.doesNotMatch(page, /shot carousel|carousel-dot|carousel-next|carousel-prev/u);
  }
});

test(
  'built site stays usable at responsive breakpoints and exposes both install task chains',
  {
    skip: siteChrome
      ? false
      : 'Set COSPACE_E2E_CHROME or CHROME_BIN to Chrome or Chromium to verify the built site',
    timeout: 120_000,
  },
  async () => {
    if (!siteChrome) throw new Error('A Chromium executable is unavailable');
    const { directory } = await ensureBuiltSite();
    const storeUrl =
      'https://chromewebstore.google.com/detail/cospace-%C2%B7-ai-document-wor/jockepmekohomfpoeckifgcmigffigak';
    const expectedZipUrl = 'https://github.com/hanfang5057-byte/co-space/releases';
    await withStaticSite(directory, async (base) => {
      await withSiteBrowser(base, async (browserPort) => {
        const port = Number(browserPort);
        for (const language of ['zh', 'en'] as const) {
          const debuggerUrl = await openTab(port, language === 'zh' ? `${base}/` : `${base}/en/`);
          const releaseFocus = await focusPage(debuggerUrl);
          const connection = await connect(debuggerUrl);
          const evaluate = (expression: string) => evaluateOn(connection, expression);
          try {
            await until(
              async () =>
                (await evaluate(
                  'String(document.readyState === "complete" && Boolean(document.querySelector(".command .copy")))',
                )) === 'true',
              `${language} responsive page did not hydrate`,
            );
            await evaluate('document.fonts.ready.then(() => "fonts ready")');
            await new Promise((resolve) => setTimeout(resolve, 300));

            for (const width of [320, 390, 640, 641, 768, 1440] as const) {
              await setViewport(connection, width);
              await evaluate(
                'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve("framed"))))',
              );
              const layout = JSON.parse(
                await evaluate(`
                  JSON.stringify((() => {
                    const menu = document.querySelector('.site-menu');
                    const nav = document.querySelector('.site-nav');
                    const visible = (selector) => {
                      const element = document.querySelector(selector);
                      const box = element?.getBoundingClientRect();
                      return Boolean(element && box && box.width > 0 && box.height > 0);
                    };
                    return {
                      width: innerWidth,
                      docScroll: document.documentElement.scrollWidth,
                      bodyScroll: document.body.scrollWidth,
                      scrollWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
                      menuDisplay: menu ? getComputedStyle(menu).display : '',
                      navDisplay: nav ? getComputedStyle(nav).display : '',
                      summaryVisible: visible('.site-menu summary'),
                      langVisible: visible('.site-header__actions > .lang-switch'),
                      heroCtas: [...document.querySelectorAll('.hero__cta a')].map((a) => a.getAttribute('href')),
                      storeHref: document.querySelector('.store-btn')?.getAttribute('href') ?? '',
                      zipHref: document.querySelector('.zip-fallback a')?.getAttribute('href') ?? '',
                      dshNextVisible: visible('#dsh .install-next'),
                      browserNextVisible: visible('#browser-extension .install-next'),
                      offenders: [...document.querySelectorAll('body *')]
                        .filter((element) => element.getBoundingClientRect().right > innerWidth + 1)
                        .slice(0, 8)
                        .map((element) => ({
                          tag: element.tagName,
                          className: element.className,
                          id: element.id,
                          right: Math.round(element.getBoundingClientRect().right),
                          width: Math.round(element.getBoundingClientRect().width),
                        })),
                    };
                  })())
                `),
              ) as {
                width: number;
                docScroll: number;
                bodyScroll: number;
                scrollWidth: number;
                menuDisplay: string;
                navDisplay: string;
                summaryVisible: boolean;
                langVisible: boolean;
                heroCtas: string[];
                storeHref: string;
                zipHref: string;
                dshNextVisible: boolean;
                browserNextVisible: boolean;
                offenders: unknown[];
              };
              assert.equal(layout.width, width, `${language} viewport width at ${width}px`);
              assert.ok(
                layout.scrollWidth <= width,
                `${language} has horizontal overflow at ${width}px (doc ${layout.docScroll}, body ${layout.bodyScroll}): ${JSON.stringify(layout.offenders)}`,
              );
              assert.deepEqual(
                layout.heroCtas,
                ['#dsh', '#browser-extension'],
                `${language} hero CTAs at ${width}px`,
              );
              assert.equal(layout.storeHref, storeUrl, `${language} store link at ${width}px`);
              assert.equal(layout.zipHref, expectedZipUrl, `${language} ZIP link at ${width}px`);
              assert.equal(layout.dshNextVisible, true, `${language} DSH next step at ${width}px`);
              assert.equal(
                layout.browserNextVisible,
                true,
                `${language} browser next step at ${width}px`,
              );

              if (width <= 768) {
                assert.equal(layout.menuDisplay, 'block', `${language} menu at ${width}px`);
                assert.equal(layout.navDisplay, 'none', `${language} nav at ${width}px`);
                assert.equal(layout.summaryVisible, true, `${language} menu trigger at ${width}px`);
                await evaluate('document.querySelector(".site-menu summary").click(); "clicked"');
                const menu = JSON.parse(
                  await evaluate(`
                    JSON.stringify((() => {
                      const details = document.querySelector('.site-menu');
                      const panel = details?.querySelector('.site-menu__panel');
                      const lang = panel?.querySelector('.lang-switch');
                      const box = lang?.getBoundingClientRect();
                      const links = [...(panel?.querySelectorAll('a') ?? [])];
                      return {
                        open: Boolean(details?.open),
                        hrefs: links.map((a) => a.getAttribute('href')),
                        allVisible: links.every((a) => {
                          const rect = a.getBoundingClientRect();
                          return rect.width > 0 && rect.height > 0;
                        }),
                        langHref: lang?.getAttribute('href') ?? '',
                        langVisible: Boolean(box && box.width > 0 && box.height > 0),
                      };
                    })())
                  `),
                ) as {
                  open: boolean;
                  hrefs: (string | null)[];
                  allVisible: boolean;
                  langHref: string;
                  langVisible: boolean;
                };
                assert.equal(menu.open, true, `${language} menu did not open at ${width}px`);
                assert.equal(menu.allVisible, true, `${language} menu links hidden at ${width}px`);
                assert.ok(
                  menu.hrefs.includes('#why'),
                  `${language} menu missing Why at ${width}px`,
                );
                assert.ok(
                  menu.hrefs.includes('#install'),
                  `${language} menu missing Install at ${width}px`,
                );
                assert.equal(
                  menu.langHref,
                  language === 'zh' ? '/en/' : '/',
                  `${language} language link at ${width}px`,
                );
                assert.equal(
                  menu.langVisible,
                  true,
                  `${language} language link hidden at ${width}px`,
                );
                await evaluate('document.querySelector(".site-menu summary").click(); "clicked"');
              } else {
                assert.notEqual(layout.navDisplay, 'none', `${language} desktop nav at ${width}px`);
                assert.equal(layout.menuDisplay, 'none', `${language} desktop menu at ${width}px`);
                assert.equal(
                  layout.langVisible,
                  true,
                  `${language} desktop language switch at ${width}px`,
                );
              }
            }

            for (const width of [390, 320] as const) {
              await setViewport(connection, width);
              await evaluate(
                'new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve("framed"))))',
              );
              await evaluate(`
                window.__reviseWriteText = navigator.clipboard.writeText.bind(navigator.clipboard);
                Object.defineProperty(navigator.clipboard, 'writeText', {
                  configurable: true,
                  value: () => Promise.reject(new Error('clipboard denied')),
                });
                "stubbed"
              `);
              await evaluate('document.querySelector(".command .copy").click(); "clicked"');
              const manual = language === 'zh' ? '请手动复制' : 'Copy manually';
              await until(
                async () =>
                  (await evaluate('document.querySelector(".command .copy").textContent')) ===
                  manual,
                `${language} copy failure label did not render at ${width}px`,
              );
              const geometry = JSON.parse(
                await evaluate(`
                  JSON.stringify((() => {
                    const code = document.querySelector('.command code').getBoundingClientRect();
                    const button = document.querySelector('.command .copy').getBoundingClientRect();
                    const command = document.querySelector('.command');
                    return {
                      overlaps: !(
                        code.right <= button.left ||
                        button.right <= code.left ||
                        code.bottom <= button.top ||
                        button.bottom <= code.top
                      ),
                      commandScroll: command.scrollWidth,
                      commandClient: command.clientWidth,
                      pageScroll: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
                      width: innerWidth,
                    };
                  })())
                `),
              ) as {
                overlaps: boolean;
                commandScroll: number;
                commandClient: number;
                pageScroll: number;
                width: number;
              };
              assert.equal(
                geometry.overlaps,
                false,
                `${language} copy button overlaps command at ${width}px`,
              );
              assert.ok(
                geometry.commandScroll <= geometry.commandClient,
                `${language} command box overflows at ${width}px`,
              );
              assert.ok(
                geometry.pageScroll <= geometry.width,
                `${language} copy failure causes page overflow at ${width}px`,
              );
              await evaluate(`
                Object.defineProperty(navigator.clipboard, 'writeText', {
                  configurable: true,
                  value: window.__reviseWriteText,
                });
                "restored"
              `);
              await new Promise((resolve) => setTimeout(resolve, 1700));
            }
          } finally {
            connection.close();
            releaseFocus();
          }
        }

        const switchDebuggerUrl = await openTab(port, `${base}/`);
        const switchFocus = await focusPage(switchDebuggerUrl);
        const switchConnection = await connect(switchDebuggerUrl);
        const switchEvaluate = (expression: string) => evaluateOn(switchConnection, expression);
        try {
          await setViewport(switchConnection, 320);
          await until(
            async () =>
              (await switchEvaluate('String(document.readyState === "complete")')) === 'true',
            'language switch page did not load',
          );
          await switchEvaluate('document.querySelector(".site-menu summary").click(); "clicked"');
          await switchEvaluate(
            'document.querySelector(".site-menu__panel .lang-switch").click(); "clicked"',
          );
          await until(
            async () => (await switchEvaluate('location.pathname')) === '/en/',
            'language switch did not navigate to English',
          );
        } finally {
          switchConnection.close();
          switchFocus();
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
              await until(
                async () =>
                  (await evaluate(
                    'String(document.readyState === "complete" && Boolean(document.querySelector(".command .copy")))',
                  )) === 'true',
                `${language} did not hydrate`,
              );
              await new Promise((resolve) => setTimeout(resolve, 300));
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
