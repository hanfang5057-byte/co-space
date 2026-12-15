import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { chromeBinary, withBrowserPage, until, type BrowserPage } from './support/browser.ts';

async function entry(language: 'en' | 'zh') {
  const css = await Promise.all(
    ['popup-tokens', 'ui'].map((name) =>
      readFile('apps/browser-extension/' + name + '.css', 'utf8'),
    ),
  );
  return `
    import map from './packages/locales/chrome-message-map.json';
    import extension from './packages/locales/extension/${language}.json';
    import review from './packages/locales/review/${language}.json';
    const messages = new Map(
      Object.entries(map).map(([key, { name, placeholders }]) => {
        const split = key.indexOf('.');
        const text = (key.startsWith('extension.') ? extension : review)[
          key.slice(split + 1)
        ];
        return [
          name,
          (values = []) =>
            text.replace(/{(.*?)}/g, (_, key) => values[placeholders.indexOf(key)]),
        ];
      }),
    );
    document.body.className = 'extension-page';
    document.head.appendChild(document.createElement('style')).textContent =
      ${JSON.stringify(css.join('\n'))} +
      '*{font-family:Arial,"PingFang SC","Noto Sans CJK SC",sans-serif!important;transition:none!important;animation:none!important}';
    Date.now = () => 1760000000000;
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (text) => {
          window.copied = text;
        },
      },
    });
    const ok = (result) => ({ ok: true, result });
    const currentVersion = '1.2.3';
    const listeners = new Set();
    let mode = 'conflict';
    window.change = (next) => {
      mode = next;
      for (const listener of listeners)
        listener({
          type: 'bridge-state',
          connected: mode !== 'offline',
          inUse: false,
        });
    };
    window.copyFor = (key) => extension[key];
    window.chrome.runtime = {
      id: 'a'.repeat(32),
      getManifest: () => ({ version: '1.0.0' }),
      onMessage: {
        addListener: (f) => listeners.add(f),
        removeListener: (f) => listeners.delete(f),
      },
      async sendMessage({ type }) {
        const live = ['partial', 'all', 'restart', 'failed'].includes(mode);
        switch (type) {
          case 'bridge-ping':
            return mode === 'conflict'
              ? { ok: false, code: 'BRIDGE_IN_USE' }
              : ok({
                  companionVersion: currentVersion,
                  negotiatedProtocolVersion: 1,
                });
          case 'review-api':
            return ok([]);
          case 'sessions':
            return ok({
              sessions: live
                ? [
                    {
                      instanceId: 'fixed',
                      agent: 'codex',
                      lastSeenAt: Date.now(),
                      companionVersion:
                        mode === 'restart' ? '1.2.2' : currentVersion,
                    },
                  ]
                : [],
            });
          case 'agents':
            return mode === 'unknown'
              ? undefined
              : ok({
                  agents: ['codex', 'workbuddy'].map((id, i) => ({
                    id,
                    installed: true,
                    labelled: true,
                    configured: live && (i === 0 || mode !== 'partial'),
                  })),
                });
          case 'companion-update-query':
            return ok({
              currentVersion,
              capabilities: ['start'],
              check: {
                state: 'up_to_date',
                currentVersion,
                latestVersion: currentVersion,
              },
              operation:
                mode === 'failed'
                  ? {
                      schemaVersion: 1,
                      operationId: 'a'.repeat(16),
                      phase: 'failed',
                      version: '1.2.4',
                    }
                  : null,
            });
          default:
            window.__errors.push(type);
        }
      },
    };
    window.chrome.i18n = {
      getMessage: (name, values) => messages.get(name)(values),
    };
    require('./apps/browser-extension/popup-entry.tsx');
  `;
}

async function expectView(page: BrowserPage, required: string[], forbidden: string[]) {
  for (const selector of required)
    assert.equal(
      await page.evaluate(
        '!!document.querySelector(' + JSON.stringify(selector) + ')?.checkVisibility()',
      ),
      true,
      'missing ' + selector,
    );
  for (const selector of forbidden)
    assert.equal(
      await page.evaluate('!!document.querySelector(' + JSON.stringify(selector) + ')'),
      false,
      'unexpected ' + selector,
    );
  assert.deepEqual(await page.evaluate('window.__errors'), []);
}

// Font rendering varies by OS. Keep the pixel delta reviewable without rewriting the reference.
async function compareConflict(page: BrowserPage, language: string) {
  const before = await readFile('test/fixtures/popup/' + language + '.png');
  const after = await page.screenshot(360, 600);
  const folder = 'artifacts/popup/' + language;
  await mkdir(folder, { recursive: true });
  const delta = await page.evaluate(`
    (async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 360;
      canvas.height = 600;
      const ctx = canvas.getContext('2d');
      async function pixels(data) {
        const image = new Image();
        image.src = 'data:image/png;base64,' + data;
        await image.decode();
        if (image.width !== 360 || image.height !== 600)
          throw Error('unexpected viewport');
        ctx.drawImage(image, 0, 0);
        return ctx.getImageData(0, 0, 360, 600);
      }
      const a = await pixels('${before.toString('base64')}');
      const b = await pixels('${after.toString('base64')}');
      let changed = 0;
      for (let i = 0; i < a.data.length; i += 4) {
        const different = a.data
          .slice(i, i + 4)
          .some((value, j) => value !== b.data[i + j]);
        if (different) changed++;
        b.data.set(different ? [255, 0, 90, 255] : [255, 255, 255, 255], i);
      }
      ctx.putImageData(b, 0, 0);
      return { changed, png: canvas.toDataURL().split(',')[1] };
    })();
  `);
  assert.ok(
    delta &&
      typeof delta === 'object' &&
      'png' in delta &&
      typeof delta.png === 'string' &&
      'changed' in delta &&
      typeof delta.changed === 'number',
  );
  await Promise.all([
    writeFile(folder + '/before.png', before),
    writeFile(folder + '/after.png', after),
    writeFile(folder + '/diff.png', Buffer.from(delta.png, 'base64')),
  ]);
  if (delta.changed) console.info(language, delta.changed, 'changed pixels in', folder);
  if (process.env.COSPACE_POPUP_STRICT === '1') assert.equal(delta.changed, 0, folder);
}

for (const language of ['en', 'zh'] as const)
  test(
    'popup with simulated host and clipboard / ' + language,
    { skip: chromeBinary ? false : 'Chrome unavailable' },
    async () => {
      await withBrowserPage(await entry(language), async (page) => {
        const run = page.evaluate;
        const status = (key: string) =>
          run(
            'document.querySelector(".companion-version-status span")?.textContent===window.copyFor(' +
              JSON.stringify(key) +
              ')',
          );
        const wait = (expr: string) => until(() => run(expr), expr, 80);
        await wait('!!document.querySelector(".conflict-retry")');
        await expectView(
          page,
          ['.conflict-page', '.conflict-retry'],
          ['.settings-screen', '.recent-section'],
        );
        await compareConflict(page, language);
        assert.equal(
          await run(
            'document.querySelector("#conflict-title").textContent===window.copyFor("popup.conflict.title")',
          ),
          true,
        );
        await run('change("none")');
        await wait('!!document.querySelector(".status-dot.is-success")');
        await run('document.querySelector(".status-pill").click()');
        await wait('document.querySelectorAll(".agent-copy").length===2');
        await expectView(
          page,
          ['.settings-screen', '.agent-copy'],
          ['.recent-section', '.conflict-page'],
        );
        await run('document.querySelector(".agent-copy").click()');
        await wait('!!window.copied');
        await run('change("unknown")');
        await wait('!!document.querySelector(".agent-note")');
        await expectView(page, ['.agent-note'], ['.settings-summary', '.agent-copy']);
        await run('change("offline")');
        await wait('!document.querySelector(".companion-version-status").hidden');
        assert.equal(await status('popup.bridge.status.notConnected'), true);
        await run('change("partial")');
        await wait('document.querySelectorAll(".agent-copy").length===1');
        await expectView(
          page,
          ['.settings-summary', '.agent-copy'],
          ['.agent-note', '.companion-version-status:not([hidden])'],
        );
        await run('change("all")');
        await wait('!document.querySelector(".agent-copy")');
        const clean = () =>
          expectView(
            page,
            ['.settings-summary'],
            ['.agent-copy', '.agent-prompt', '.settings-prompt-title'],
          );
        await clean();
        await run(
          'document.querySelector(".settings-screen").appendChild(document.createElement("textarea")).className="agent-prompt"',
        );
        await assert.rejects(clean, /unexpected .agent-prompt/);
        await run('document.querySelector(".agent-prompt").remove();change("failed")');
        await wait('!!document.querySelector(".settings-prompt-title")');
        await expectView(
          page,
          ['.copy-prompt-button', '.companion-version-status'],
          ['.agent-prompt'],
        );
        assert.equal(await status('popup.update.failed'), true);
        await run('change("restart")');
        await until(() => status('popup.update.restart'), 'restart message', 80);
        if (process.env.COSPACE_POPUP_REPRO === '1') {
          await writeFile(
            'artifacts/popup/' + language + '/restart.png',
            await page.screenshot(360, 600),
          );
          await expectView(page, ['.companion-version-status'], ['.agent-prompt']);
        }
        await expectView(page, ['.companion-version-status'], ['.agent-note']);
      });
    },
  );
