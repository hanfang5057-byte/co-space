import { unzipSync } from 'fflate';
import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import { realpath, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  evaluatePage,
  extensionIdFromKey,
  listTargets,
  focusPage,
  openTab,
} from '../scripts/lib/cdp-page.mts';
import { chromeBinary, withBrowserPage, until, type BrowserPage } from './support/browser.ts';

const root = path.resolve(import.meta.dirname, '..');
const extensionChrome =
  process.env.COSPACE_E2E_CHROME ||
  (chromeBinary && /chromium|chrome for testing/i.test(chromeBinary) ? chromeBinary : undefined);
const TEST_EXTENSION_ID = 'a'.repeat(32);
const TEST_EXECUTABLE = '/test/bin/cospace-companion';
const TEST_CONFIGURE_SCRIPT = '/test/scripts/configure-workbuddy-browser-mcp.mts';
const TEST_DEV_HOME = '/test/dev-home';
const PROMPT_KEYS = {
  install: 'popup.prompt.text',
  update: 'popup.prompt.updateText',
  configure: 'popup.prompt.configureText',
} as const;

async function expectedPrompt(
  language: 'en' | 'zh',
  kind: keyof typeof PROMPT_KEYS,
  agent: string | null = null,
  extensionId = TEST_EXTENSION_ID,
): Promise<string> {
  const catalog = JSON.parse(
    await readFile(`packages/locales/extension/${language}.json`, 'utf8'),
  ) as Record<string, string>;
  const prompt = catalog[PROMPT_KEYS[kind]];
  if (typeof prompt !== 'string') throw new Error(`missing ${PROMPT_KEYS[kind]} in ${language}`);
  return prompt
    .replaceAll('{extensionId}', extensionId)
    .replaceAll('<executable>', TEST_EXECUTABLE)
    .replaceAll('<你的名字>', agent ?? '<你的名字>')
    .replaceAll('<your-name>', agent ?? '<your-name>');
}

async function expectedDevelopmentPrompt(
  language: 'en' | 'zh',
  agent: string | null = null,
): Promise<string> {
  const catalog = JSON.parse(
    await readFile(`packages/locales/extension/${language}.json`, 'utf8'),
  ) as Record<string, string>;
  const key =
    agent === 'codex'
      ? 'popup.prompt.developmentConfigureCodexText'
      : 'popup.prompt.developmentConfigureText';
  const prompt = catalog[key];
  if (typeof prompt !== 'string') throw new Error(`missing ${key} in ${language}`);
  return prompt
    .replaceAll('<executable>', TEST_EXECUTABLE)
    .replaceAll('<configure-script>', TEST_CONFIGURE_SCRIPT)
    .replaceAll('<dev-home>', TEST_DEV_HOME)
    .replaceAll('<你的名字>', agent ?? '<你的名字>')
    .replaceAll('<your-name>', agent ?? '<your-name>');
}

function assertPromptContract(
  language: 'en' | 'zh',
  kind: keyof typeof PROMPT_KEYS,
  text: string,
  agent: string | null = null,
  extensionId = TEST_EXTENSION_ID,
): void {
  const lower = text.toLowerCase();
  assert.ok(text.includes('mcpServers'), `${language} ${kind} must explain the MCP handoff`);
  assert.ok(
    text.includes(`--extension-id ${extensionId}`),
    `${language} ${kind} must carry the real extension id`,
  );
  assert.ok(text.includes('--agent'), `${language} ${kind} must include the Agent label argument`);
  if (language === 'en') {
    for (const fragment of [
      'does not modify an existing mcp.json',
      'keeping other servers',
      'restart the assistant',
      'confirm the assistant chip is online',
      'still unconfigured',
    ])
      assert.ok(lower.includes(fragment), `en ${kind} is missing ${fragment}`);
  } else {
    for (const fragment of [
      '不会修改现有的 mcp.json',
      '保留其他服务器',
      '重启助手',
      '确认「AI 助手」显示在线',
      '仍未配置',
    ])
      assert.ok(text.includes(fragment), `zh ${kind} is missing ${fragment}`);
  }
  if (kind === 'configure') {
    if (language === 'en') {
      assert.ok(
        lower.includes('register the browser bridge'),
        'en configure prompt must say install-host registers the browser bridge',
      );
      assert.equal(
        lower.includes('prints only'),
        false,
        'en configure prompt must not claim install-host only prints',
      );
    } else {
      assert.ok(
        text.includes('注册浏览器桥接'),
        'zh configure prompt must say install-host registers the browser bridge',
      );
      assert.equal(
        text.includes('只打印'),
        false,
        'zh configure prompt must not claim install-host only prints',
      );
    }
    assert.ok(
      text.includes(`--agent ${agent ?? (language === 'en' ? '<your-name>' : '<你的名字>')}`),
      `${language} configure prompt must carry the requested Agent label`,
    );
    assert.ok(text.includes('install-host'), `${language} configure prompt must register the host`);
  } else {
    assert.ok(text.includes('install.sh'), `${language} ${kind} must include install.sh`);
    assert.ok(text.includes('install.ps1'), `${language} ${kind} must include install.ps1`);
    assert.ok(
      text.includes(`-ExtensionId '${extensionId}'`),
      `${language} ${kind} must include the PowerShell extension id`,
    );
  }
}

async function entry(
  language: 'en' | 'zh',
  initialMode = 'conflict',
  development = false,
  packaged = false,
) {
  const css = packaged
    ? []
    : await Promise.all(
        ['popup-tokens', 'ui'].map((name) =>
          readFile('apps/browser-extension/' + name + '.css', 'utf8'),
        ),
      );
  return `
    import {readSessionHistory} from './apps/browser-extension/session-history.ts';
    import manifest from './apps/browser-extension/manifest.json';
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
            text.replace(/{(.*?)}/g, (match, key) => {
              const index = placeholders.indexOf(key);
              return index === -1 ? match : values[index];
            }),
        ];
      }),
    );
    if(!${packaged}){
    document.body.className = 'extension-page';
    document.head.appendChild(document.createElement('style')).textContent =
      ${JSON.stringify(css.join('\n'))} +
      '*{font-family:Arial,"PingFang SC","Noto Sans CJK SC",sans-serif!important;transition:none!important;animation:none!important}';
    }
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
    window.chrome.storage = {local:{async get(key) {
      if (window.storageMode === 'failed') throw new Error('storage unavailable');
      if (window.storageMode === 'invalid') return {[key]:{at:'broken'}};
      if (mode === 'idle' || window.remembered) return {[key]:{at:Date.now()-31*24*60*60*1000}};
      return {};
    }}};
    window.chrome.runtime = {
      id: 'a'.repeat(32),
      getManifest: () => ({ version: '1.0.0', key: ${development} ? manifest.key : 'store-key' }),
      onMessage: {
        addListener: (f) => listeners.add(f),
        removeListener: (f) => listeners.delete(f),
      },
      async sendMessage({ type, method }) {
        const live = ['partial', 'all', 'restart', 'failed', 'mismatch'].includes(mode);
        switch (type) {
          case 'bridge-ping': {
            if (window.failure) return { ok: false, code: window.failure };
            if (mode === 'pending') return new Promise(resolve => {
              window.finishProbe = (code) => resolve({ok:false,code});
            });
            const result =
              mode === 'fresh'
                ? { ok: false, code: 'HOST_NOT_FOUND' }
                : mode === 'conflict'
                ? { ok: false, code: 'BRIDGE_IN_USE' }
                : mode === 'incompatible'
                  ? { ok: false, code: 'UPDATE_EXTENSION' }
                : mode === 'environment'
                  ? { ok: false, code: 'ENVIRONMENT_MISMATCH' }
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
          case 'bridge-state-query':
            return ok({ inUse: mode === 'conflict' });
          case 'review-api':
            if (method === 'getTreeSnapshot') return ok({ documents: [], nodes: [], treeRevision: 1 });
            return ok([]);
          case 'sessions': {
            const data = ok({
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
                    history: await readSessionHistory(),
                  });
            if (window.deferSessions)
              return new Promise((resolve) => {
                window.pendingSessions.push(() => resolve(data));
              });
            return data;
          }
          case 'agents':
            return mode === 'environment'
              ? ok({ executable: null, agents: [] })
              : mode === 'unknown' || mode === 'fresh'
              ? undefined
              : ok({
                  executable: ${JSON.stringify(TEST_EXECUTABLE)},
                  configureScript: ${JSON.stringify(TEST_CONFIGURE_SCRIPT)},
                  developmentHome: ${JSON.stringify(TEST_DEV_HOME)},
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
            return mode === 'environment'
              ? { ok: false, code: 'ENVIRONMENT_MISMATCH' }
              : ['pending', 'fresh'].includes(mode)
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
    ${packaged ? '' : "require('./apps/browser-extension/popup-entry.tsx');"}
  `;
}

/** Allow the private extension page to read back the clipboard it just wrote. */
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
      const id = 1;
      const handle = (event: MessageEvent) => {
        const message = JSON.parse(event.data) as { id?: unknown; error?: unknown };
        if (message.id !== id) return;
        socket.removeEventListener('message', handle);
        if (message.error) reject(new Error('Could not grant clipboard permission'));
        else resolve();
      };
      socket.addEventListener('message', handle);
      socket.send(
        JSON.stringify({
          id,
          method: 'Browser.grantPermissions',
          params: {
            origin,
            permissions: ['clipboardReadWrite', 'clipboardSanitizedWrite'],
          },
        }),
      );
    });
  } catch (error) {
    socket.close();
    throw error;
  }
  return () => socket.close();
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

describe('browser popup', { concurrency: 4 }, () => {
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
          if (typeof copied !== 'string') throw new Error('expected copied update prompt');
          assert.equal(
            copied,
            await expectedPrompt(language, 'update'),
            'the update prompt must be copied in full',
          );
          assertPromptContract(language, 'update', copied);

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

  for (const language of ['en', 'zh'] as const) {
    test(
      'development popup diagnoses missing registration without installer / ' + language,
      { skip: chromeBinary ? false : 'Chrome unavailable' },
      async () => {
        await withBrowserPage(await entry(language, 'fresh', true), async (page) => {
          const run = page.evaluate;
          await until(() => run('!!document.querySelector(".status-pill")'), 'popup');
          await run('document.querySelector(".status-pill").click()');
          await until(
            () => run('document.body.innerText.includes("dev:browser-extension")'),
            'development guidance',
          );
          assert.equal(await run('document.body.innerText.includes(chrome.runtime.id)'), true);
          await expectView(
            page,
            ['.companion-version-status button'],
            ['.settings-first-run', '.copy-prompt-button', '.agent-other'],
          );
          await run('change("none")');
          await until(
            () => run('document.querySelectorAll(".agent-copy").length===2'),
            'unconfigured development Agents',
          );
          await expectView(
            page,
            ['.settings-summary', '.agent-copy', '.agent-other'],
            ['.copy-prompt-button', '.settings-first-run', '.agent-prompt'],
          );
          await run('document.querySelectorAll(".agent-copy")[0].click()');
          await until(() => run('!!window.copied'), 'copied Codex dev prompt');
          const codexText = await run('window.copied');
          if (typeof codexText !== 'string') throw new Error('expected copied Codex dev prompt');
          assert.equal(codexText, await expectedDevelopmentPrompt(language, 'codex'));
          assert.equal(codexText.includes('[mcp_servers."cospace-browser-test"]'), true);
          assert.equal(codexText.includes('--restore'), true);
          assert.equal(codexText.includes(TEST_CONFIGURE_SCRIPT), true);
          await run(
            'window.copied = undefined; document.querySelectorAll(".agent-copy")[1].click()',
          );
          await until(() => run('!!window.copied'), 'copied JSON dev prompt');
          const agentText = await run('window.copied');
          if (typeof agentText !== 'string') throw new Error('expected copied dev prompt');
          assert.equal(agentText, await expectedDevelopmentPrompt(language, 'workbuddy'));
          assert.equal(
            agentText.includes('install-host --extension-id'),
            false,
            'the development prompt must not register the release Host',
          );
          assert.equal(agentText.includes(TEST_CONFIGURE_SCRIPT), true);
          await run('window.copied = undefined; document.querySelector(".agent-other").click()');
          await until(() => run('!!window.copied'), 'copied dev generic prompt');
          const genericText = await run('window.copied');
          if (typeof genericText !== 'string')
            throw new Error('expected copied generic dev prompt');
          assert.equal(genericText, await expectedDevelopmentPrompt(language));
          assert.equal(genericText.includes('TOML'), true);
        });
      },
    );
    for (const storageMode of ['failed', 'invalid'])
      test(
        'missing Host with ' +
          storageMode +
          ' history keeps registration diagnostics / ' +
          language,
        { skip: chromeBinary ? false : 'Chrome unavailable' },
        async () => {
          await withBrowserPage(await entry(language, 'pending'), async (page) => {
            const run = page.evaluate;
            await until(() => run('!!window.finishProbe'), 'pending probe');
            await run(
              `window.storageMode="${storageMode}";document.querySelector(".status-pill").click();finishProbe("HOST_NOT_FOUND")`,
            );
            await until(
              () =>
                run(
                  'document.body.innerText.includes(window.copyFor("popup.bridge.registrationMissing"))',
                ),
              'missing registration',
            );
            await expectView(
              page,
              ['.companion-version-status button'],
              ['.settings-first-run', '.copy-prompt-button', '.agent-copy', '.agent-other'],
            );
            await run(
              'window.storageMode="empty";window.failure="HOST_NOT_FOUND";document.querySelector(".companion-version-status button").click()',
            );
            await until(
              () => run('!!document.querySelector(".settings-first-run .copy-prompt-button")'),
              'confirmed empty history allows installation',
            );
          });
        },
      );
    test(
      'pending and failed probes only offer safe retry / ' + language,
      { skip: chromeBinary ? false : 'Chrome unavailable' },
      async () => {
        await withBrowserPage(await entry(language, 'pending'), async (page) => {
          const run = page.evaluate;
          await until(() => run('!!window.finishProbe'), 'pending probe');
          await run('document.querySelector(".status-pill").click()');
          await until(
            () => run('!!document.querySelector(".companion-version-status")'),
            'checking',
          );
          await expectView(
            page,
            ['.settings-section'],
            ['.settings-first-run', '.companion-version-status button'],
          );
          await run('finishProbe("HOST_FORBIDDEN")');
          await until(
            () => run('document.body.innerText.includes(chrome.runtime.id)'),
            'registration guidance',
          );
          for (const [code, key] of [
            ['HOST_START_FAILED', 'startFailed'],
            ['HOST_EXITED', 'exited'],
            ['UNKNOWN', 'unreachable'],
            ['HOST_NOT_FOUND', 'registrationMissing'],
          ]) {
            await run(
              `window.remembered=true;window.failure="${code}";document.querySelector(".companion-version-status button").click()`,
            );
            await until(
              () => run(`document.body.innerText.includes(window.copyFor("popup.bridge.${key}"))`),
              'diagnosis ' + key,
            );
            assert.equal(
              await run(
                '!!document.querySelector(".settings-first-run,.copy-prompt-button,.agent-other:enabled,.agent-copy:enabled")',
              ),
              false,
            );
          }
        });
      },
    );
  }

  for (const language of ['en', 'zh'] as const)
    test(
      'popup refuses to offer update instructions for a build environment mismatch / ' + language,
      { skip: chromeBinary ? false : 'Chrome unavailable' },
      async () => {
        await withBrowserPage(await entry(language, 'environment'), async (page) => {
          const run = page.evaluate;
          const wait = (expr: string) => until(() => run(expr), expr, 80);
          await wait('!!document.querySelector(".status-pill")');
          await run('document.querySelector(".status-pill").click()');
          await wait(
            'document.querySelector(".settings-copy span")?.textContent===window.copyFor("popup.bridge.environmentMismatch")',
          );
          assert.equal(
            await run('document.querySelector(".companion-version-status").hidden'),
            true,
            'the update-status box must stay hidden for a build environment mismatch',
          );
          await expectView(
            page,
            ['.settings-screen', '.settings-copy'],
            [
              '.settings-prompt-title',
              '.settings-prompt-description',
              '.copy-prompt-button',
              '.companion-version-status:not([hidden])',
            ],
          );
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
          if (typeof copied !== 'string') throw new Error('expected copied install prompt');
          assert.equal(
            copied,
            await expectedPrompt(language, 'install'),
            'the install prompt must be copied in full',
          );
          assertPromptContract(language, 'install', copied);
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
          if (typeof agentText !== 'string') throw new Error('expected copied configure prompt');
          assert.equal(
            agentText,
            await expectedPrompt(language, 'configure', 'codex'),
            'an online connector must copy the configure prompt for a labelled Agent',
          );
          assertPromptContract(language, 'configure', agentText, 'codex');
          assert.equal(agentText.includes('install.sh'), false);

          await run('window.copied = undefined; document.querySelector(".agent-other").click()');
          await wait('!!window.copied');
          const genericText = await run('window.copied');
          if (typeof genericText !== 'string') throw new Error('expected copied generic prompt');
          assert.equal(
            genericText,
            await expectedPrompt(language, 'configure'),
            'the generic online prompt must keep the Agent placeholder',
          );
          assertPromptContract(language, 'configure', genericText);
          assert.equal(genericText.includes('install.sh'), false);
          assert.equal(genericText.includes('--agent other'), false);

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
});

/** CI supplies the same verified directory that the Companion round trip loads. */
async function packagedExtension(profile: string): Promise<string> {
  const existing = process.env.COSPACE_E2E_EXTENSION;
  if (existing) return realpath(existing);
  const build = spawnSync(
    process.platform === 'win32' ? 'npm.cmd' : 'npm',
    ['run', 'build:browser-extension'],
    {
      cwd: root,
      encoding: 'utf8',
      timeout: 120_000,
    },
  );
  assert.ifError(build.error);
  assert.equal(build.status, 0, build.stdout + build.stderr);
  const extensionDirectory = path.join(await realpath(profile), 'release');
  const archive = unzipSync(
    await readFile(path.join(root, 'apps/browser-extension/dist/cospace-browser-extension.zip')),
  );
  for (const [name, data] of Object.entries(archive)) {
    const file = path.resolve(extensionDirectory, name);
    if (!file.startsWith(extensionDirectory + path.sep)) throw new Error('Invalid ZIP path');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, data);
  }
  return extensionDirectory;
}

test(
  'packaged extension popup copies the complete install prompt with its real extension id',
  {
    skip: extensionChrome
      ? false
      : 'Set COSPACE_E2E_CHROME to Chrome for Testing or Chromium to load the packaged extension',
    timeout: 180_000,
  },
  async () => {
    if (!extensionChrome) throw new Error('A Chromium executable is unavailable');
    const profile = await mkdtemp(path.join(os.tmpdir(), 'cospace-packaged-popup-'));
    let chrome: ReturnType<typeof spawn> | undefined;
    let releaseFocus: (() => void) | undefined;
    let closeClipboard: (() => void) | undefined;
    try {
      const extensionDirectory = await packagedExtension(profile);
      // Chromium derives the id from the absolute directory for a keyless ZIP.
      const extensionId = extensionIdFromKey(
        Buffer.from(extensionDirectory, process.platform === 'win32' ? 'utf16le' : 'utf8').toString(
          'base64',
        ),
      );
      if (!extensionId) throw new Error('Missing release extension id');
      const popupUrl = `chrome-extension://${extensionId}/popup.html`;
      chrome = spawn(
        extensionChrome,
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
          `--load-extension=${extensionDirectory}`,
          `--disable-extensions-except=${extensionDirectory}`,
          'about:blank',
        ],
        { stdio: 'ignore' },
      );
      const port = await until(
        async () =>
          (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0],
        'Chrome did not start',
        400,
      );
      // Navigating to an extension URL on the command line can race registration.
      const origin = `chrome-extension://${extensionId}`;
      await until(
        async () =>
          (await listTargets(Number(port))).some(
            (target) => target.type === 'service_worker' && target.url.startsWith(origin + '/'),
          ),
        'The packaged extension service worker did not start',
      );
      closeClipboard = await grantClipboardRead(Number(port), origin);
      const debuggerUrl = await openTab(Number(port), popupUrl);
      releaseFocus = await focusPage(debuggerUrl);
      const evaluate = (expression: string) => evaluatePage({ debuggerUrl }, expression);
      await until(
        async () =>
          (await evaluate(`String(Boolean(document.querySelector('.status-pill')))`)) === 'true',
        'The packaged popup did not render',
      );
      assert.equal(await evaluate('location.origin'), `chrome-extension://${extensionId}`);
      await until(
        async () => (await evaluate('String(document.hasFocus())')) === 'true',
        'The packaged popup did not gain clipboard focus',
      );
      const language = await evaluate('document.documentElement.lang');
      const locale = language.startsWith('zh') ? 'zh' : language === 'en' ? 'en' : undefined;
      if (!locale) throw new Error(`Unexpected packaged popup language: ${language}`);
      await evaluate('document.querySelector(".status-pill").click(); "clicked"');
      await until(
        async () =>
          (await evaluate(`String(Boolean(document.querySelector('.copy-prompt-button')))`)) ===
          'true',
        'The packaged install prompt did not open',
      );
      const expected = await expectedPrompt(locale, 'install', null, extensionId);
      await evaluate('document.querySelector(".copy-prompt-button").click(); "clicked"');
      const copied = await until(async () => {
        const text = await evaluate('navigator.clipboard.readText()');
        return text === expected ? text : undefined;
      }, 'The packaged popup did not copy the complete install prompt');
      assert.equal(copied, expected);
      assertPromptContract(locale, 'install', copied, null, extensionId);
    } finally {
      releaseFocus?.();
      closeClipboard?.();
      chrome?.kill('SIGKILL');
      await new Promise((resolve) => setTimeout(resolve, 100));
      await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  },
);

// Serialized into Chromium so canvas resolves computed color-mix() values to sRGB.
async function popupContrast(selector: string) {
  const el = document.querySelector(selector)!;
  const style = getComputedStyle(el);
  await Promise.all(el.getAnimations().map((a) => a.finished));
  const ctx = document.createElement('canvas').getContext('2d')!;
  function luminance(color: string) {
    ctx.clearRect(0, 0, 1, 1);
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, 1, 1);
    const pixel = ctx.getImageData(0, 0, 1, 1).data;
    if (pixel[3] !== 255) throw new Error('Expected opaque paint for ' + selector);
    const [r = 0, g = 0, b = 0] = Array.from(pixel, (v) => v / 255).map((v) =>
      v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4,
    );
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  const bg = luminance(style.backgroundColor);
  function contrast(color: string) {
    const fg = luminance(color);
    return (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
  }
  const foreground = el.matches('.conflict-page')
    ? getComputedStyle(el.querySelector('h1')!).color
    : style.color;
  const ratios: Record<string, number> = { text: contrast(foreground) };
  if (el.matches('.conflict-page, .space-app')) {
    // Resolve the expected host colors outside the component cascade.
    const reference = document.createElement('span');
    reference.style.color = 'var(--popup-ink)';
    reference.style.backgroundColor = el.matches('.conflict-page')
      ? 'var(--popup-surface)'
      : 'var(--popup-canvas)';
    document.documentElement.append(reference);
    const expected = getComputedStyle(reference);
    if (foreground !== expected.color || style.backgroundColor !== expected.backgroundColor)
      throw new Error('Host theme overridden on ' + selector);
    reference.remove();
  }
  if (el.matches('.status-pill')) {
    for (const name of ['word', 'count', 'chevron', 'separator', 'dot']) {
      const part = getComputedStyle(el.querySelector('.status-' + name)!);
      ratios[name] = contrast(
        ['separator', 'dot'].includes(name) ? part.backgroundColor : part.color,
      );
    }
  }
  return { ratios, background: style.backgroundColor, bg };
}

async function checkContrast(page: BrowserPage, selectors: string[]) {
  for (const scheme of ['dark', 'light'] as const) {
    await page.setColorScheme(scheme);
    for (const selector of selectors) {
      await until(
        () => page.evaluate(`document.querySelector('${selector}')?.getClientRects().length`),
        selector,
        40,
      );
      let normal;
      for (const hover of ['.status-pill', '.primary-button', '.empty-state'].includes(selector)
        ? [false, true]
        : [false]) {
        await page.forceHover(selector, hover);
        const { ratios, background, bg } = (await page.evaluate(
          `(${popupContrast.toString()})('${selector}')`,
        )) as Awaited<ReturnType<typeof popupContrast>>;
        if (selector !== '.primary-button')
          assert.equal(bg < 0.5, scheme === 'dark', scheme + selector + background);
        if (hover && selector !== '.empty-state') assert.notEqual(background, normal);
        else normal = background;
        for (const [name, value] of Object.entries(ratios)) {
          const minimum = ['dot', 'separator', 'chevron'].includes(name) ? 3 : 4.5;
          assert.ok(value >= minimum, `${scheme} ${selector} hover=${hover} ${name} ${value}`);
        }
      }
    }
  }
}
test('packaged extension theme contrast', { skip: !chromeBinary, timeout: 180000 }, async (t) => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'cospace-theme-'));
  t.after(() => rm(profile, { recursive: true, force: true }));
  const directory = await packagedExtension(profile);
  const popup = {
    directory,
    html: await readFile(path.join(directory, 'popup.html'), 'utf8'),
    files: ['popup.js', 'popup-tokens.css', 'ui.css'],
  };
  for (const mode of ['idle', 'fresh', 'incompatible', 'review', 'conflict', 'preview']) {
    await t.test(mode, async () => {
      const review = mode === 'review' || mode === 'conflict';
      const preview = mode === 'preview';
      const packaged = review
        ? {
            directory,
            html: await readFile(path.join(directory, 'review.html'), 'utf8'),
            files: ['review.bundle.js', 'review.bundle.css'],
          }
        : preview
          ? {
              directory,
              html: '<!doctype html><link rel="stylesheet" href="/preview.css"><div id="root"></div><script src="/preview.js"></script>',
              files: ['preview.js', 'preview.css'],
            }
          : popup;
      const bootstrap = preview
        ? `
 history.replaceState(null,'','/review/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/ZG9j/');
 window.fetch=async()=>Response.json({result:{id:'doc',title:'Preview',content:'Preview content',version:0,revision:1,createdAt:null,updatedAt:'2026-01-01T00:00:00.000Z',suggestions:[],comments:[],editable:true}});
 `
        : await entry('en', mode, false, true);
      await withBrowserPage(
        bootstrap,
        async (page) => {
          await page.setViewport(800, 800);
          if (mode === 'idle') {
            await until(
              () =>
                page.evaluate(
                  'document.querySelector(".status-word")?.textContent==="Connected" && document.querySelector(".status-count")?.textContent==="0 agents active"',
                ),
              'connected without agents',
              50,
            );
            await checkContrast(page, ['.status-pill']);
          } else if (mode === 'fresh') {
            await checkContrast(page, ['.status-pill', '.primary-button', '.empty-state']);
          } else if (mode === 'incompatible') {
            await until(
              () => page.evaluate('!!document.querySelector(".status-pill .is-warn")'),
              'warning',
              50,
            );
            await page.evaluate('document.querySelector(".status-pill").click()');
            await checkContrast(page, [
              '.companion-version-status:not([hidden]) button:enabled',
              '.status-chip.tone-warn',
            ]);
          } else if (mode === 'conflict') await checkContrast(page, ['.conflict-page']);
          else {
            if (preview)
              await until(
                () => page.evaluate('document.body.innerText.includes("Preview content")'),
                'preview document',
                60,
              );
            await checkContrast(page, ['.space-app.cospace-theme']);
          }
        },
        packaged,
      );
    });
  }
});
