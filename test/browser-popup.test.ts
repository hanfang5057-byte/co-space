import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { chromeBinary, withBrowserPage, until, type BrowserPage } from './support/browser.ts';

async function entry(language: 'en' | 'zh', initialMode = 'conflict') {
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
    window.copyCalls = [];
    window.delayCopies = false;
    window.resolveCopy = (index) => {
      const call = window.copyCalls[index];
      if (!call?.resolve) throw new Error('copy is not pending');
      call.resolve();
    };
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (text) => {
          const call = { text, resolve: null };
          window.copyCalls.push(call);
          if (window.delayCopies)
            await new Promise((resolve) => {
              call.resolve = resolve;
            });
          if (window.failCopy) throw new Error('copy failed');
          window.copied = text;
        },
      },
    });
    const ok = (result) => ({ ok: true, result });
    const currentVersion = '1.2.3';
    const listeners = new Set();
    let mode = ${JSON.stringify(initialMode)};
    window.failCopy = false;
    window.setCopyFailure = (next) => {
      window.failCopy = next;
    };
    window.broadcastPings = false;
    window.broadcastPingFailures = false;
    window.deferSessions = false;
    window.pendingSessions = [];
    window.resolveSessions = () => {
      for (const resume of window.pendingSessions.splice(0)) resume();
    };
    window.change = (next) => {
      mode = next;
      for (const listener of listeners)
        listener({
          type: 'bridge-state',
          connected: mode !== 'offline' && mode !== 'fresh',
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
        const live = ['partial', 'all', 'restart', 'failed', 'mismatch'].includes(mode);
        switch (type) {
          case 'bridge-ping': {
            const result =
              mode === 'fresh'
                ? { ok: false, code: 'HOST_UNAVAILABLE' }
                : mode === 'conflict'
                ? { ok: false, code: 'BRIDGE_IN_USE' }
                : mode === 'incompatible'
                  ? { ok: false, code: 'UPDATE_EXTENSION' }
                : ok({
                    companionVersion: currentVersion,
                    negotiatedProtocolVersion: 1,
                  });
            if (window.broadcastPings && result.ok)
              for (const listener of listeners)
                listener({ type: 'bridge-state', connected: true, inUse: false });
            if (window.broadcastPingFailures && !result.ok)
              for (const listener of listeners)
                listener({ type: 'bridge-state', connected: false, inUse: false });
            return result;
          }
          case 'review-api':
            return ok([]);
          case 'sessions': {
            const data =
              mode === 'fresh'
                ? ok({ sessions: [], lastSession: null })
                : ok({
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
                    lastSession:
                      mode === 'idle'
                        ? { at: Date.now() - 31 * 24 * 60 * 60 * 1000 }
                        : null,
                  });
            if (window.deferSessions)
              return new Promise((resolve) => {
                window.pendingSessions.push(() => resolve(data));
              });
            return data;
          }
          case 'agents':
            return mode === 'unknown' || mode === 'fresh'
              ? undefined
              : ok({
                  agents: ['codex', 'workbuddy'].map((id, i) => ({
                    id,
                    installed: true,
                    labelled: true,
                    configured:
                      (mode === 'idle' ||
                        mode === 'incompatible' ||
                        ['partial', 'all', 'restart', 'failed'].includes(mode)) &&
                      (i === 0 || mode !== 'partial'),
                  })),
                });
          case 'companion-update-query':
            return mode === 'fresh'
              ? { ok: false, code: 'HOST_UNAVAILABLE' }
              : ok({
              currentVersion,
              capabilities: mode === 'incompatible' ? ['check'] : ['start'],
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
          [
            '.recent-section',
            '.conflict-page',
            '.agent-prompt',
            '.settings-prompt-title',
            '.settings-prompt-description',
          ],
        );
        await run('document.querySelector(".agent-copy").click()');
        await wait('!!window.copied');
        await run('change("unknown")');
        await wait('!!document.querySelector(".agent-note")');
        assert.equal(
          await run(
            'document.querySelector(".agent-note").textContent===window.copyFor("popup.agent.unavailable")',
          ),
          true,
        );
        await expectView(page, ['.agent-note'], ['.settings-summary', '.agent-copy']);
        await run('change("offline")');
        await wait('!document.querySelector(".companion-version-status").hidden');
        assert.equal(await status('popup.bridge.unreachable'), true);
        await expectView(
          page,
          ['.companion-version-status'],
          ['.agent-prompt', '.settings-prompt-title', '.settings-prompt-description'],
        );
        await run('change("partial")');
        await wait('document.querySelectorAll(".agent-copy").length===1');
        await expectView(
          page,
          ['.settings-summary', '.agent-copy'],
          [
            '.agent-note',
            '.companion-version-status:not([hidden])',
            '.agent-prompt',
            '.settings-prompt-title',
            '.settings-prompt-description',
          ],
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
        await run('change("idle")');
        await wait(
          '!document.querySelector(".agent-copy") && !!document.querySelector(".settings-summary")',
        );
        await expectView(
          page,
          ['.settings-summary'],
          [
            '.agent-copy',
            '.agent-prompt',
            '.settings-prompt-title',
            '.settings-prompt-description',
            '.companion-version-status:not([hidden])',
          ],
        );
        if (process.env.COSPACE_POPUP_REPRO === '1') {
          await writeFile(
            'artifacts/popup/' + language + '/idle.png',
            await page.screenshot(360, 600),
          );
        }
        await run('change("restart")');
        await until(() => status('popup.update.restart'), 'restart message', 80);
        if (process.env.COSPACE_POPUP_REPRO === '1') {
          await writeFile(
            'artifacts/popup/' + language + '/restart.png',
            await page.screenshot(360, 600),
          );
        }
        await expectView(
          page,
          ['.companion-version-status'],
          ['.agent-note', '.agent-prompt', '.settings-prompt-title'],
        );
      });
    },
  );

for (const language of ['en', 'zh'] as const)
  test(
    'popup keeps update instructions when compatibility needs attention / ' + language,
    { skip: chromeBinary ? false : 'Chrome unavailable' },
    async () => {
      await withBrowserPage(await entry(language, 'incompatible'), async (page) => {
        const run = page.evaluate;
        const wait = (expr: string) => until(() => run(expr), expr, 80);
        await wait('!!document.querySelector(".status-pill")');
        await run('document.querySelector(".status-pill").click()');
        await wait('!document.querySelector(".companion-version-status").hidden');
        assert.equal(
          await run(
            'document.querySelector(".companion-version-status span").textContent===window.copyFor("popup.bridge.status.incompatible")',
          ),
          true,
        );
        await expectView(
          page,
          ['.settings-prompt-title', '.settings-prompt-description', '.copy-prompt-button'],
          ['.agent-prompt', '.settings-first-run'],
        );
        if (process.env.COSPACE_POPUP_REPRO === '1') {
          await writeFile(
            'artifacts/popup/' + language + '/incompatible.png',
            await page.screenshot(360, 600),
          );
        }
        await run('document.querySelector(".copy-prompt-button").click()');
        await wait('!!window.copied');
        const copied = await run('window.copied');
        assert.ok(
          typeof copied === 'string' && copied.includes('a'.repeat(32)),
          'expected the update prompt to carry the extension id',
        );

        await run('window.broadcastPingFailures = true; change("incompatible")');
        await run('new Promise((resolve) => setTimeout(resolve, 20))');
        assert.equal(
          await run('!!document.querySelector(".settings-prompt-title")'),
          true,
          'a disconnect broadcast from the probe itself must not hide the update prompt',
        );
        assert.equal(
          await run(
            'document.querySelector(".companion-version-status span").textContent===window.copyFor("popup.bridge.status.incompatible")',
          ),
          true,
        );
        await run('window.broadcastPingFailures = false');
      });
    },
  );

for (const language of ['en', 'zh'] as const)
  test(
    'popup first-run install prompt and reconnect / ' + language,
    { skip: chromeBinary ? false : 'Chrome unavailable' },
    async () => {
      await withBrowserPage(await entry(language, 'fresh'), async (page) => {
        const run = page.evaluate;
        const wait = (expr: string) => until(() => run(expr), expr, 80);
        await wait('!!document.querySelector(".status-pill")');
        await run('document.querySelector(".status-pill").click()');
        await wait('!!document.querySelector(".settings-first-run")');
        await expectView(
          page,
          ['.settings-first-run', '.copy-prompt-button', '.first-run-title'],
          [
            '.settings-section',
            '.agent-prompt',
            '.agent-copy',
            '.agent-other',
            '.settings-prompt-title',
            '.companion-version-status',
          ],
        );

        await run('document.querySelector(".copy-prompt-button").click()');
        await wait('!!window.copied');
        const copied = await run('window.copied');
        if (typeof copied !== 'string') throw new Error('expected copied text');
        assert.ok(copied.includes('a'.repeat(32)) && copied.includes('--extension-id'), copied);
        assert.equal(
          await run(
            'document.querySelector(".action-status").textContent===window.copyFor("popup.copy.promptCopied")',
          ),
          true,
        );

        await run(`
          window.copied = undefined;
          window.setCopyFailure(true);
          window.__originalExec = document.execCommand;
          document.execCommand = () => false;
        `);
        await run('document.querySelector(".copy-prompt-button").click()');
        await wait(
          'document.querySelector(".action-status").textContent===window.copyFor("popup.copy.failed")',
        );
        assert.equal(await run('window.copied === undefined'), true);

        await run(`
          window.setCopyFailure(false);
          document.execCommand = window.__originalExec;
        `);
        await run('document.querySelector(".copy-prompt-button").click()');
        await wait('!!window.copied');
        await wait(
          'document.querySelector(".action-status").textContent===window.copyFor("popup.copy.promptCopied")',
        );

        await run('change("none")');
        await wait(
          '!document.querySelector(".settings-first-run") && !!document.querySelector(".settings-section")',
        );
        await expectView(page, ['.settings-section', '.agent-copy'], ['.settings-first-run']);
      });
    },
  );

for (const language of ['en', 'zh'] as const)
  test(
    'popup copy feedback follows the actual result and isolates buttons / ' + language,
    { skip: chromeBinary ? false : 'Chrome unavailable' },
    async () => {
      await withBrowserPage(await entry(language, 'none'), async (page) => {
        const run = page.evaluate;
        const wait = (expr: string) => until(() => run(expr), expr, 80);
        await wait('!!document.querySelector(".status-pill")');
        await run('document.querySelector(".status-pill").click()');
        await wait('document.querySelectorAll(".agent-copy").length===2');

        await run(`
          window.copied = undefined;
          window.setCopyFailure(true);
          window.__originalExec = document.execCommand;
          document.execCommand = () => false;
        `);
        await run('document.querySelectorAll(".agent-copy")[0].click()');
        await wait(
          'document.querySelectorAll(".agent-copy")[0].textContent===window.copyFor("popup.copy.failed")',
        );
        assert.equal(await run('window.copied === undefined'), true);
        assert.equal(
          await run(
            'document.querySelectorAll(".agent-copy")[1].textContent===window.copyFor("popup.agent.copy")',
          ),
          true,
        );

        await run(`
          window.setCopyFailure(false);
          document.execCommand = window.__originalExec;
        `);
        await run('document.querySelectorAll(".agent-copy")[1].click()');
        await wait('!!window.copied');
        await wait(
          'document.querySelectorAll(".agent-copy")[1].textContent===window.copyFor("popup.agent.copied")',
        );
        assert.equal(
          await run(
            'document.querySelectorAll(".agent-copy")[0].textContent===window.copyFor("popup.copy.failed")',
          ),
          true,
        );

        await run('window.copied = undefined');
        await run('document.querySelectorAll(".agent-copy")[0].click()');
        await wait('!!window.copied');
        const agentText = await run('window.copied');
        assert.ok(
          typeof agentText === 'string' &&
            agentText.includes('--agent codex') &&
            agentText.includes('install-host') &&
            !agentText.includes('install.sh'),
          'an online connector must use the configure prompt for a labelled Agent',
        );

        await run('window.copied = undefined; document.querySelector(".agent-other").click()');
        await wait('!!window.copied');
        const genericText = await run('window.copied');
        assert.ok(
          typeof genericText === 'string' &&
            genericText.includes('install-host') &&
            !genericText.includes('install.sh') &&
            (genericText.includes('--agent <your-name>') ||
              genericText.includes('--agent <你的名字>')) &&
            !genericText.includes('--agent other'),
          'the generic online prompt must keep the Agent placeholder and not install again',
        );

        const start = Number(await run('window.copyCalls.length'));
        await run(
          'window.delayCopies = true; window.setCopyFailure(false); window.copied = undefined;',
        );
        await run('document.querySelectorAll(".agent-copy")[0].click()');
        await run('document.querySelectorAll(".agent-copy")[0].click()');
        await wait(`window.copyCalls.length === ${start + 2}`);
        await run(`window.resolveCopy(${start + 1})`);
        await wait(
          'document.querySelectorAll(".agent-copy")[0].textContent===window.copyFor("popup.agent.copied")',
        );
        await run(
          `window.setCopyFailure(true); window.resolveCopy(${start}); new Promise((resolve) => setTimeout(resolve, 0))`,
        );
        assert.equal(
          await run(
            'document.querySelectorAll(".agent-copy")[0].textContent===window.copyFor("popup.agent.copied")',
          ),
          true,
          'a late result from an older click must not overwrite the newer outcome',
        );
        await run('window.delayCopies = false; window.setCopyFailure(false);');
      });
    },
  );

for (const language of ['en', 'zh'] as const)
  test(
    'popup reconnect drops stale sessions and keeps the summary aligned / ' + language,
    { skip: chromeBinary ? false : 'Chrome unavailable' },
    async () => {
      await withBrowserPage(await entry(language, 'none'), async (page) => {
        const run = page.evaluate;
        const wait = (expr: string) => until(() => run(expr), expr, 80);
        await wait('!!document.querySelector(".status-pill")');
        await run('document.querySelector(".status-pill").click()');
        await wait('document.querySelectorAll(".agent-copy").length===2');

        await run('change("offline")');
        await wait('!document.querySelector(".companion-version-status").hidden');
        assert.equal(
          await run(
            'document.querySelector(".companion-version-status span").textContent===window.copyFor("popup.bridge.unreachable")',
          ),
          true,
        );
        await expectView(page, ['.settings-section', '.agent-copy'], ['.agent-prompt']);

        await run('window.deferSessions = true; change("mismatch")');
        await wait('window.pendingSessions.length > 0');
        await run('change("offline")');
        await run('window.resolveSessions(); window.deferSessions = false');
        await run('new Promise((resolve) => setTimeout(resolve, 20))');
        assert.equal(
          await run(
            'document.querySelector(".companion-version-status span").textContent===window.copyFor("popup.bridge.unreachable")',
          ),
          true,
          'a delayed session response must not revive an offline connection',
        );
        assert.equal(await run('document.querySelectorAll(".agent-copy").length'), 2);

        await run('window.broadcastPings = true; change("mismatch")');
        await wait('!!document.querySelector(".settings-list .status-chip.tone-success")');
        await wait('document.querySelectorAll(".agent-copy").length===1');
        const expected = await run(
          'window.copyFor("popup.agent.summary").replace("{total}","2").replace("{unconfigured}","1")',
        );
        assert.equal(
          await run('document.querySelector(".settings-summary").textContent'),
          expected,
        );
        assert.equal(
          await run(
            'document.querySelectorAll(".settings-list")[1].querySelectorAll(".status-chip").length',
          ),
          1,
          'the online session wins the row while the remaining Agent is unconfigured',
        );
        await run('window.broadcastPings = false');
      });
    },
  );
