/**
 * Shared browser page harness for behaviour tests.
 *
 * Builds one esbuild entry, serves it from a loopback HTTP server, launches a
 * headless Chromium and hands the caller a `Runtime.evaluate` function. The page
 * is served over HTTP rather than `file://` so exceptions keep their stack
 * instead of arriving as "Script error.".
 */
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { build } from 'esbuild';

const windowsChrome = [
  process.env.PROGRAMFILES,
  process.env['PROGRAMFILES(X86)'],
  process.env.LOCALAPPDATA,
]
  .filter((root): root is string => Boolean(root))
  .map((root) => path.join(root, 'Google', 'Chrome', 'Application', 'chrome.exe'));

export const chromeBinary = [
  process.env.CHROME_BIN,
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ...windowsChrome,
].find((file): file is string => typeof file === 'string' && existsSync(file));

const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Retry `probe` until it returns something truthy or the attempts run out. */
export async function until<T>(
  probe: () => Promise<T> | T,
  message: string,
  attempts = 200,
): Promise<T> {
  for (let index = 0; index < attempts; index += 1) {
    try {
      const result = await probe();
      if (result) return result;
    } catch {
      /* the page is still starting */
    }
    await pause(50);
  }
  throw new Error(message);
}

export interface BrowserPage {
  pressEnter(): Promise<void>;
  pressKey(key: string, code: string, keyCode: number, modifiers?: number): Promise<void>;
  moveMouse(x: number, y: number): Promise<void>;
  setColorScheme(value: 'light' | 'dark'): Promise<void>;
  forceHover(selector: string, hover: boolean): Promise<void>;
  screenshot(width: number, height: number): Promise<Buffer>;
  evaluate(expression: string): Promise<unknown>;
  setViewport(width: number, height: number): Promise<void>;
  wheel(options: { x: number; y: number; deltaY: number }): Promise<void>;
  click(options: { x: number; y: number }): Promise<void>;
}

export async function withBrowserPage(
  entry: string,
  run: (page: BrowserPage) => Promise<void>,
  packaged?: { directory: string; html: string; files: string[] },
): Promise<void> {
  if (!chromeBinary) throw new Error('Chrome binary is unavailable');
  const dir = await mkdtemp(path.join(tmpdir(), 'cospace-page-'));
  let chromeProcess: ChildProcess | undefined;
  let socket: WebSocket | undefined;
  let httpServer: ReturnType<typeof createServer> | undefined;
  try {
    await build({
      stdin: { contents: entry, resolveDir: globalThis.process.cwd(), loader: 'jsx' },
      bundle: true,
      format: 'iife',
      jsx: 'automatic',
      outfile: path.join(dir, 'app.js'),
      loader: { '.svg': 'dataurl', '.png': 'dataurl', '.css': 'css' },
      logLevel: 'silent',
    });
    const css = existsSync(path.join(dir, 'app.css'))
      ? '<link rel="stylesheet" href="/app.css">'
      : '';
    const bootstrap = `<script>window.__errors=[];window.addEventListener("error",(event)=>window.__errors.push(String(event.error && event.error.stack || event.message)));window.addEventListener("unhandledrejection",(event)=>window.__errors.push(String(event.reason && event.reason.stack || event.reason)));</script><script src="/app.js"></script>`;
    // Install the simulated host before executing the packaged page's own scripts.
    if (packaged) {
      for (const file of packaged.files)
        await copyFile(path.join(packaged.directory, file), path.join(dir, file));
    }
    const html = packaged
      ? packaged.html.replace('<script', bootstrap + '<script')
      : `<div id="root"></div>${css}${bootstrap}`;
    await writeFile(path.join(dir, 'index.html'), html);
    const server = createServer(async (request, response) => {
      try {
        const name = decodeURIComponent(request.url === '/' ? '/index.html' : (request.url ?? '/'));
        const body = await readFile(path.join(dir, name));
        response.setHeader(
          'content-type',
          name.endsWith('.js')
            ? 'text/javascript'
            : name.endsWith('.css')
              ? 'text/css'
              : 'text/html',
        );
        response.end(body);
      } catch {
        response.statusCode = 404;
        response.end('not found');
      }
    });
    httpServer = server;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const profile = path.join(dir, 'profile');
    chromeProcess = spawn(
      chromeBinary,
      [
        '--headless',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--remote-debugging-port=0',
        `--user-data-dir=${profile}`,
        `${origin}/index.html`,
      ],
      { stdio: 'ignore' },
    );
    const port = await until(
      async () => (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0],
      'Chrome did not start',
      400,
    );
    const tab = await until(
      async () =>
        (
          (await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as Array<{
            url: string;
            webSocketDebuggerUrl: string;
          }>
        ).find((item) => item.url.startsWith(origin)),
      'The page did not open',
    );
    if (!tab) throw new Error('The page did not open');
    const connected = new WebSocket(tab.webSocketDebuggerUrl);
    socket = connected;
    await new Promise<void>((resolve, reject) => {
      connected.addEventListener('open', () => resolve(), { once: true });
      connected.addEventListener('error', reject, { once: true });
    });
    let id = 0;
    const command = (method: string, params: Record<string, unknown>): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const requestId = ++id;
        const handle = (event: MessageEvent) => {
          const message = JSON.parse(event.data);
          if (message.id !== requestId) return;
          connected.removeEventListener('message', handle);
          if (message.error || message.result.exceptionDetails)
            reject(
              new Error(
                `Browser evaluation failed: ${JSON.stringify(message.result ?? message.error)}`,
              ),
            );
          else
            resolve(
              method === 'Runtime.evaluate'
                ? message.result.result.value
                : method === 'Page.captureScreenshot'
                  ? message.result.data
                  : message.result,
            );
        };
        connected.addEventListener('message', handle);
        connected.send(
          JSON.stringify({
            id: requestId,
            method,
            params,
          }),
        );
      });
    await run({
      async pressEnter() {
        for (const type of ['keyDown', 'keyUp'])
          await command('Input.dispatchKeyEvent', {
            type,
            text: type === 'keyDown' ? '\r' : '',
            key: 'Enter',
            code: 'Enter',
            windowsVirtualKeyCode: 13,
          });
      },
      async pressKey(key, code, keyCode, modifiers = 0) {
        for (const type of ['rawKeyDown', 'keyUp'])
          await command('Input.dispatchKeyEvent', {
            type,
            key,
            code,
            modifiers,
            windowsVirtualKeyCode: keyCode,
          });
      },
      async moveMouse(x, y) {
        await command('Input.dispatchMouseEvent', {
          type: 'mouseMoved',
          x,
          y,
          button: 'none',
          buttons: 0,
        });
      },
      async setColorScheme(value) {
        await command('Emulation.setEmulatedMedia', {
          features: [{ name: 'prefers-color-scheme', value }],
        });
      },
      async forceHover(selector, hover) {
        await command('CSS.disable', {});
        if (!hover) return;
        await command('DOM.enable', {});
        await command('CSS.enable', {});
        const { root } = (await command('DOM.getDocument', {})) as { root: { nodeId: number } };
        const { nodeId } = (await command('DOM.querySelector', {
          nodeId: root.nodeId,
          selector,
        })) as { nodeId: number };
        await command('CSS.forcePseudoState', {
          nodeId,
          forcedPseudoClasses: ['hover'],
        });
      },
      evaluate: (expression) =>
        command('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }),
      async setViewport(width, height) {
        await command('Emulation.setDeviceMetricsOverride', {
          width,
          height,
          deviceScaleFactor: 1,
          mobile: false,
        });
      },
      async wheel({ x, y, deltaY }) {
        await command('Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x,
          y,
          deltaX: 0,
          deltaY,
        });
      },
      async click({ x, y }) {
        await command('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x,
          y,
          button: 'left',
          clickCount: 1,
        });
        await command('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x,
          y,
          button: 'left',
          clickCount: 1,
        });
      },
      async screenshot(width, height) {
        await command('Emulation.setDeviceMetricsOverride', {
          width,
          height,
          deviceScaleFactor: 1,
          mobile: false,
        });
        await command('Runtime.evaluate', {
          expression:
            'Promise.all([document.fonts.ready,...Array.from(document.images,i=>i.decode())]).then(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(()=>done(true)))))',
          awaitPromise: true,
        });
        const data = await command('Page.captureScreenshot', { format: 'png' });
        if (typeof data !== 'string') throw new Error('Missing screenshot');
        return Buffer.from(data, 'base64');
      },
    });
  } finally {
    socket?.close();
    httpServer?.close();
    chromeProcess?.kill('SIGKILL');
    await pause(100);
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
  }
}
