import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { build } from 'esbuild';

const chrome = [
  process.env.CHROME_BIN,
  '/usr/bin/google-chrome',
  '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].find((file): file is string => typeof file === 'string' && existsSync(file));
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
async function until<T>(fn: () => Promise<T> | T, message: string, attempts = 200): Promise<T> {
  for (let index = 0; index < attempts; index += 1) {
    try {
      const result = await fn();
      if (result) return result;
    } catch {
      /* the page is still starting */
    }
    await pause(50);
  }
  throw new Error(message);
}

/**
 * A double click on "send" must prompt the Agent once. The dialog closes on the
 * first click and the toolbar button only re-renders later, so two calls can
 * reach the hook; the hook owns the guard because it is the only layer that sees
 * the whole operation.
 */
test(
  'a double click on send prompts the conversation once',
  { skip: !chrome, timeout: 30000 },
  async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cospace-send-'));
    let chromeProcess: ChildProcess | undefined;
    let socket: WebSocket | undefined;
    let httpServer: ReturnType<typeof createServer> | undefined;
    try {
      await build({
        stdin: {
          contents: `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {useSpaceReview} from './packages/review-ui/src/SpaceApp.tsx';
      const reviewDocument = {
        id: 'doc-1',
        title: 'Behaviour',
        content: 'hello world',
        version: 0,
        revision: 1,
        suggestions: [],
        comments: [{
          id: 'comment-1',
          docId: 'doc-1',
          status: 'pending',
          quote: 'hello',
          body: 'please revise',
          anchor: {from: 0, to: 5, version: 0},
          createdAt: '2026-01-01T00:00:00.000Z',
          updatedAt: '2026-01-01T00:00:00.000Z',
        }],
      };
      window.__sendCalls = 0;
      const api = async (method) => {
        if (method === 'readDocument') return JSON.parse(JSON.stringify(reviewDocument));
        if (method === 'listDocuments') return {documents: [{id: 'doc-1', title: 'Behaviour', revision: 1}], treeRevision: 1};
        return {};
      };
      const adapter = {
        capabilities: {available: ['conversation.send']},
        conversation: {
          canCreate: false,
          send: async () => {
            window.__sendCalls += 1;
            await new Promise((resolve) => setTimeout(resolve, 80));
            return {conversationId: 'session-1'};
          },
        },
        clipboard: {},
      };
      function App() {
        const review = useSpaceReview(api, 'doc-1', 'session-1', (key) => key, adapter, null);
        window.__review = review;
        return null;
      }
      createRoot(document.getElementById('root')).render(<App/>);
    `,
          resolveDir: globalThis.process.cwd(),
          loader: 'jsx',
        },
        bundle: true,
        format: 'iife',
        jsx: 'automatic',
        outfile: path.join(dir, 'app.js'),
        loader: { '.svg': 'dataurl', '.png': 'dataurl', '.css': 'css' },
        logLevel: 'silent',
      });
      await writeFile(
        path.join(dir, 'index.html'),
        '<div id="root"></div><script>window.__errors=[];window.addEventListener("error",(event)=>window.__errors.push(String(event.error && event.error.stack || event.message)));window.addEventListener("unhandledrejection",(event)=>window.__errors.push(String(event.reason && event.reason.stack || event.reason)));</script><script src="app.js"></script>',
      );
      if (!chrome) throw new Error('Chrome binary is unavailable');
      // Serve the page over HTTP: file:// scripts are treated as cross-origin and
      // their exceptions arrive as "Script error." with no stack.
      const server = createServer(async (request, response) => {
        try {
          const body = await readFile(
            path.join(
              dir,
              decodeURIComponent(
                request.url === '/' ? '/index.html' : (request.url ?? '/index.html'),
              ),
            ),
          );
          response.setHeader(
            'content-type',
            request.url?.endsWith('.js') ? 'text/javascript' : 'text/html',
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
        chrome,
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
        async () =>
          (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).split('\n')[0],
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
      const evaluate = (expression: string): Promise<unknown> =>
        new Promise((resolve, reject) => {
          const requestId = ++id;
          const handle = (event: MessageEvent) => {
            const message = JSON.parse(event.data);
            if (message.id !== requestId) return;
            connected.removeEventListener('message', handle);
            if (message.error || message.result.exceptionDetails)
              reject(new Error('Browser evaluation failed'));
            else resolve(message.result.result.value);
          };
          connected.addEventListener('message', handle);
          connected.send(
            JSON.stringify({
              id: requestId,
              method: 'Runtime.evaluate',
              params: { expression, returnByValue: true },
            }),
          );
        });
      try {
        await until(
          async () =>
            Boolean(
              await evaluate(
                'Boolean(window.__review && window.__review.doc && window.__review.comments.length)',
              ),
            ),
          'The review hook did not load the document',
        );
      } catch (error) {
        const diagnostics = await evaluate(
          'JSON.stringify({review: typeof window.__review, error: window.__review && window.__review.error, errors: window.__errors})',
        );
        console.error('diagnostics:', diagnostics);
        throw error;
      }

      // Both calls run before React can re-render the disabled button.
      await evaluate(`window.__review.send('current'); window.__review.send('current')`);
      await pause(400);
      const calls = await evaluate('window.__sendCalls');
      assert.equal(calls, 1, 'the conversation must be asked to process the comments once');
    } finally {
      socket?.close();
      httpServer?.close();
      chromeProcess?.kill('SIGKILL');
      // Chrome may still be flushing its profile cache; a failed cleanup must not
      // hide the assertion result.
      await pause(100);
      await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(
        () => {},
      );
    }
  },
);
