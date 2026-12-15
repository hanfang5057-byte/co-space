import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildCompanionAssets,
  COMPANION_PLATFORMS,
  COMPANION_SKILL_NAME,
} from '../scripts/build-companion-assets.mts';
import { openTarget, pageTargets, evaluatePage } from '../scripts/lib/cdp-page.mts';
import { chromeBinary, until } from './support/browser.ts';
import { renderStableSite, validateStableSite } from '../scripts/site-install-policy.mts';
import { SURFACES } from '../scripts/sync-install-commands.mts';

const root = path.resolve(import.meta.dirname, '..');
const BROWSER_RELEASE = '0.9.8';
const BROWSER_COMPANION = '1.2.3';
const OS_LABELS: Record<string, string> = { darwin: 'macOS', linux: 'Linux', windows: 'Windows' };

interface BrowserAudit {
  fixture: string;
  dist: string;
  server: Server;
  base: URL;
  port: number;
}

/** Build a complete site fixture and serve its checked build output over loopback. */
async function buildSiteFixture(): Promise<BrowserAudit> {
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'cospace-site-browser-'));
  let server: Server | undefined;
  try {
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
    ]) {
      const destination = path.join(fixture, relative);
      await mkdir(path.dirname(destination), { recursive: true });
      await cp(path.join(root, relative), destination, {
        recursive: true,
        filter: (source) => !['dist', 'downloads'].includes(path.basename(source)),
      });
    }
    await symlink(path.join(root, 'node_modules'), path.join(fixture, 'node_modules'), 'junction');
    await writeFile(
      path.join(fixture, 'release/npm-version.json'),
      `${JSON.stringify({ version: BROWSER_RELEASE })}
`,
    );

    const input = path.join(fixture, 'binaries');
    const skills = path.join(fixture, 'skills');
    for (const { os, arch, binary } of COMPANION_PLATFORMS) {
      const directory = path.join(input, `${os}-${arch}`);
      await mkdir(directory, { recursive: true });
      await writeFile(path.join(directory, binary), `fixture binary for ${os}-${arch}`);
    }
    await mkdir(path.join(skills, COMPANION_SKILL_NAME), { recursive: true });
    await writeFile(path.join(skills, COMPANION_SKILL_NAME, 'SKILL.md'), '# Fixture skill\n');
    await buildCompanionAssets({
      input,
      skills,
      output: path.join(fixture, 'apps/site/downloads/browser-companion'),
      version: BROWSER_COMPANION,
    });

    const dist = path.join(fixture, 'apps/site/dist');
    const listening = createServer(async (request, response) => {
      try {
        const address = new URL(request.url ?? '/', 'http://127.0.0.1');
        let relative = decodeURIComponent(address.pathname);
        if (relative.endsWith('/')) relative += 'index.html';
        const file = path.resolve(dist, `.${relative}`);
        if (file !== dist && !file.startsWith(`${dist}${path.sep}`)) {
          response.statusCode = 404;
          response.end('not found');
          return;
        }
        const body = await readFile(file);
        const extension = path.extname(file);
        response.setHeader(
          'content-type',
          extension === '.html'
            ? 'text/html; charset=utf-8'
            : extension === '.js'
              ? 'text/javascript'
              : extension === '.css'
                ? 'text/css'
                : extension === '.json'
                  ? 'application/json'
                  : extension === '.png'
                    ? 'image/png'
                    : extension === '.svg'
                      ? 'image/svg+xml'
                      : 'application/octet-stream',
        );
        response.end(body);
      } catch {
        response.statusCode = 404;
        response.end('not found');
      }
    });
    server = listening;
    await new Promise<void>((resolve) => listening.listen(0, '127.0.0.1', resolve));
    const port = (listening.address() as { port: number }).port;
    const base = new URL(`http://127.0.0.1:${port}/`);

    const build = spawnSync(
      process.execPath,
      ['scripts/build-site.mts', '--offline', '--require-companion-downloads'],
      {
        cwd: fixture,
        env: { ...process.env, COSPACE_SITE_BASE_URL: base.href },
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
    assert.ifError(build.error);
    assert.equal(build.status, 0, build.stdout + build.stderr);
    return { fixture, dist, server: listening, base, port };
  } catch (error) {
    server?.close();
    await rm(fixture, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    throw error;
  }
}

/** Launch one disposable Chromium for the site fixture. */
async function launchSiteBrowser(base: URL, fixture: string) {
  if (!chromeBinary) throw new Error('Chrome binary is unavailable');
  const profile = path.join(fixture, 'chrome-profile');
  const chrome = spawn(
    chromeBinary,
    [
      '--headless',
      '--no-sandbox',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--remote-debugging-port=0',
      `--user-data-dir=${profile}`,
      base.href,
    ],
    { stdio: 'ignore' },
  );
  try {
    const port = await until(
      async () => (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0],
      'Chrome did not start',
      400,
    );
    const target = await until(
      async () =>
        (await pageTargets(Number(port))).find(
          (candidate) => candidate.type === 'page' && candidate.url.startsWith(base.origin),
        ),
      'The built site did not open',
    );
    if (!target) throw new Error('The built site did not open');
    return { chrome, port: Number(port), target };
  } catch (error) {
    chrome.kill('SIGKILL');
    throw error;
  }
}

async function evaluateIn(
  target: { webSocketDebuggerUrl: string },
  expression: string,
): Promise<string> {
  return evaluatePage({ debuggerUrl: target.webSocketDebuggerUrl }, expression);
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
  assert.match(build, /async function resolveDshVersion/);
  assert.match(build, /npmLatest\('dsh-plugin-space'\)/);
  // The old flow only consulted npm when `--registry-latest` was passed, which
  // let a plain deploy publish the stale checked-in literal.
  assert.doesNotMatch(build, /useRegistryLatest/);
});

test(
  'the built pages copy full install commands and only expose downloadable archives',
  {
    skip: chromeBinary ? false : 'Chromium executable missing; set CHROME_BIN',
    timeout: 120_000,
  },
  async () => {
    const audit = await buildSiteFixture();
    let chrome: ReturnType<typeof spawn> | undefined;
    try {
      const manifestUrl = new URL(
        `downloads/browser-companion/${BROWSER_COMPANION}/manifest.json`,
        audit.base,
      ).href;
      const manifest = JSON.parse(
        await readFile(
          path.join(
            audit.fixture,
            'apps/site/downloads/browser-companion',
            BROWSER_COMPANION,
            'manifest.json',
          ),
          'utf8',
        ),
      ) as {
        assets: Array<{ os: string; arch: string; file: string; size: number; sha256: string }>;
      };
      assert.equal(manifest.assets.length, COMPANION_PLATFORMS.length);
      for (const asset of manifest.assets) {
        const link = new URL(
          `downloads/browser-companion/${BROWSER_COMPANION}/${asset.file}`,
          audit.base,
        ).href;
        const response = await fetch(link);
        assert.equal(response.status, 200, link);
        const bytes = Buffer.from(await response.arrayBuffer());
        assert.equal(bytes.length, asset.size, link);
        assert.equal(createHash('sha256').update(bytes).digest('hex'), asset.sha256, link);
      }
      const manifestResponse = await fetch(manifestUrl);
      assert.equal(manifestResponse.status, 200, manifestUrl);

      const browser = await launchSiteBrowser(audit.base, audit.fixture);
      chrome = browser.chrome;
      const pages = {
        zh: browser.target,
        en: await openTarget(browser.port, new URL('en/', audit.base).href),
      };
      const expectedCommand = `dsh plugin add dsh-plugin-space@${BROWSER_RELEASE}`;
      const labels = {
        zh: { copy: '复制', copied: '已复制', manual: '请手动复制' },
        en: { copy: 'Copy', copied: 'Copied', manual: 'Copy manually' },
      } as const;

      for (const language of ['zh', 'en'] as const) {
        const target = pages[language];
        const evaluate = (expression: string) => evaluateIn(target, expression);
        await until(
          async () =>
            (await evaluate(`String(Boolean(document.querySelector('.command .copy')))`)) ===
            'true',
          'The site command did not render',
        );
        const page = JSON.parse(
          await evaluate(`JSON.stringify({
            command: document.querySelector('.command code')?.textContent || '',
            instruction: document.querySelector('.guide-prompt pre')?.textContent || '',
            links: [...document.querySelectorAll('.downloads a.dl')].map((link) => link.getAttribute('href')),
          })`),
        ) as { command: string; instruction: string; links: string[] };
        assert.equal(page.command, expectedCommand);
        assert.equal(page.links.length, manifest.assets.length);
        for (const asset of manifest.assets) {
          assert.equal(
            page.links.includes(
              new URL(`downloads/browser-companion/${BROWSER_COMPANION}/${asset.file}`, audit.base)
                .href,
            ),
            true,
            `${language} page must link to ${asset.file}`,
          );
        }
        assert.equal(page.instruction.includes(manifestUrl), true);
        for (const asset of manifest.assets)
          assert.equal(
            page.instruction.includes(
              `- ${OS_LABELS[asset.os] ?? asset.os} ${asset.arch}: ${asset.file}`,
            ),
            true,
            `${language} instruction must list ${asset.os}-${asset.arch}`,
          );

        await evaluate(`(() => {
          window.__failCopy = false;
          window.__copied = null;
          Object.defineProperty(navigator, 'clipboard', {
            configurable: true,
            value: { writeText: async (text) => {
              if (window.__failCopy) throw new Error('copy denied');
              window.__copied = text;
            } },
          });
          return 'ready';
        })()`);
        const commandButton = '.command .copy';
        const instructionButton = '.guide-prompt .copy';
        const click = async (selector: string) => {
          const result = await evaluate(`(() => {
            const button = document.querySelector(${JSON.stringify(selector)});
            if (!button) return 'missing';
            button.click();
            return 'clicked';
          })()`);
          assert.equal(result, 'clicked');
        };
        const waitLabel = (selector: string, label: string) =>
          until(
            async () =>
              (await evaluate(
                `String(document.querySelector(${JSON.stringify(selector)})?.textContent || '')`,
              )) === label,
            `${language} copy button label did not become ${label}`,
          );
        await waitLabel(commandButton, labels[language].copy);
        await click(commandButton);
        await until(
          async () =>
            (await evaluate(`String(window.__copied === ${JSON.stringify(expectedCommand)})`)) ===
            'true',
          `${language} clipboard did not receive the full command`,
        );
        await waitLabel(commandButton, labels[language].copied);

        await click(instructionButton);
        await until(
          async () =>
            (await evaluate(`String(window.__copied === ${JSON.stringify(page.instruction)})`)) ===
            'true',
          `${language} clipboard did not receive the full instruction`,
        );
        await waitLabel(instructionButton, labels[language].copied);

        await waitLabel(commandButton, labels[language].copy);
        await evaluate(`window.__failCopy = true; window.__copied = null; 'set'`);
        await click(commandButton);
        await waitLabel(commandButton, labels[language].manual);
        assert.equal(
          await evaluate('String(window.__copied === null)'),
          'true',
          'a denied copy must not report a copied value',
        );
        await evaluate(`window.__failCopy = false; 'retry'`);
        await click(commandButton);
        await until(
          async () =>
            (await evaluate(`String(window.__copied === ${JSON.stringify(expectedCommand)})`)) ===
            'true',
          `${language} retry did not copy the full command`,
        );
      }

      await rm(path.join(audit.fixture, 'apps/site/downloads'), { recursive: true, force: true });
      const preview = spawnSync(process.execPath, ['scripts/build-site.mts', '--offline'], {
        cwd: audit.fixture,
        env: { ...process.env, COSPACE_SITE_BASE_URL: audit.base.href },
        encoding: 'utf8',
        timeout: 60_000,
      });
      assert.ifError(preview.error);
      assert.equal(preview.status, 0, preview.stdout + preview.stderr);
      for (const relative of ['index.html', 'en/index.html']) {
        const html = await readFile(path.join(audit.dist, relative), 'utf8');
        assert.doesNotMatch(html, /class="dl"/, `${relative} must not invent download links`);
        assert.doesNotMatch(html, /guide-prompt/, `${relative} must not invent an instruction`);
      }
    } finally {
      chrome?.kill('SIGKILL');
      await new Promise((resolve) => setTimeout(resolve, 100));
      await new Promise<void>((resolve) => audit.server.close(() => resolve()));
      await rm(audit.fixture, {
        recursive: true,
        force: true,
        maxRetries: 5,
        retryDelay: 100,
      });
    }
  },
);

test('the site publishes paired Chinese and English pages', async () => {
  const [zh, en] = await Promise.all([
    readFile('apps/site/index.html', 'utf8'),
    readFile('apps/site/en.html', 'utf8'),
  ]);
  assert.match(zh, /<html lang="zh-CN">/);
  assert.match(en, /<html lang="en">/);
  assert.match(zh, /hreflang="en" href="https:\/\/cospace\.hakov\.cn\/en\/"/);
  assert.match(en, /hreflang="zh-CN" href="https:\/\/cospace\.hakov\.cn\/"/);
  assert.match(zh, /extension-workbench-zh\.png/);
  assert.match(en, /extension-workbench-en\.png/);
  assert.doesNotMatch(`${zh}${en}`, /preview-desktop/);
});
