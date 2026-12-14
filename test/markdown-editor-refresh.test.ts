import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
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
async function until<T>(fn: () => Promise<T> | T, message: string, attempts = 100): Promise<T> {
  for (let i = 0; i < attempts; i++) {
    try {
      const result = await fn();
      if (result) return result;
    } catch {
      /* browser still starting */
    }
    await pause(50);
  }
  throw new Error(message);
}

test(
  'open editor updates replacement decorations and clears them on decisions',
  { skip: !chrome && 'Chromium executable missing; set CHROME_BIN', timeout: 30000 },
  async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'cospace-editor-'));
    let chromeProcess: ChildProcess | undefined, socket: WebSocket | undefined;
    try {
      await build({
        stdin: {
          contents: `
      import React, {useRef, useState} from 'react';
      import {createRoot} from 'react-dom/client';
      import {MarkdownEditor} from './packages/review-ui/src/markdown-editor.tsx';
      function App() {
        const [doc, setDoc] = useState({markdown: '# 标题\\n\\n正文', suggestions: []});
        window.updateDocument = setDoc;
        return <div className="space-paper"><MarkdownEditor markdown={doc.markdown} suggestions={doc.suggestions} editorRef={useRef(null)} readOnly t={key => key}/></div>;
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
        loader: { '.svg': 'dataurl', '.png': 'dataurl' },
        logLevel: 'silent',
      });
      await writeFile(
        path.join(dir, 'index.html'),
        '<div id="root"></div><script src="app.js"></script>',
      );
      const profile = path.join(dir, 'profile');
      if (!chrome) throw new Error('Chrome binary is unavailable');
      chromeProcess = spawn(
        chrome,
        [
          '--headless',
          '--no-sandbox',
          '--disable-gpu',
          '--disable-dev-shm-usage',
          '--remote-debugging-port=0',
          `--user-data-dir=${profile}`,
          `file://${path.join(dir, 'index.html')}`,
        ],
        { stdio: 'ignore' },
      );
      // A cold GitHub runner can take well over five seconds to publish the port;
      // a short wait turned this check into a flaky failure on ubuntu-24.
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
          ).find((item: { url: string }) => item.url.startsWith('file:')),
        'Editor page did not open',
      );
      if (!tab) throw new Error('Editor page did not open');
      const connectedSocket = new WebSocket(tab.webSocketDebuggerUrl);
      socket = connectedSocket;
      await new Promise<void>((resolve, reject) => {
        connectedSocket.addEventListener('open', () => resolve(), { once: true });
        connectedSocket.addEventListener('error', reject, { once: true });
      });
      let id = 0;
      const evaluate = (expression: string): Promise<unknown> =>
        new Promise((resolve, reject) => {
          const requestId = ++id;
          const handle = (event: MessageEvent) => {
            const message = JSON.parse(event.data);
            if (message.id !== requestId) return;
            connectedSocket.removeEventListener('message', handle);
            if (message.error || message.result.exceptionDetails)
              reject(new Error('Browser evaluation failed'));
            else resolve(message.result.result.value);
          };
          connectedSocket.addEventListener('message', handle);
          connectedSocket.send(
            JSON.stringify({
              id: requestId,
              method: 'Runtime.evaluate',
              params: { expression, returnByValue: true },
            }),
          );
        });
      await until(
        () =>
          evaluate(
            `Boolean(document.querySelector('.ProseMirror') && window.updateDocument && document.querySelector('.space-milkdown-root').__spaceSuggestionRefresh)`,
          ),
        'Editor did not initialize',
      );
      const setDoc = (doc: unknown) => evaluate(`window.updateDocument(${JSON.stringify(doc)})`);
      const html = async (): Promise<string> => {
        const value = await evaluate(`document.querySelector('.ProseMirror').innerHTML`);
        if (typeof value !== 'string') throw new Error('Editor HTML was not a string');
        return value;
      };
      const original = '# 标题\n\n正文';
      const suggestion = {
        id: 1,
        status: 'pending',
        from: 2,
        to: 4,
        expected: '标题',
        replacement: '**标题**',
      };
      await setDoc({ markdown: original, suggestions: [suggestion] });
      let markup = await until(async () => {
        const value = await html();
        return value.includes('space-suggestion-delete') &&
          value.includes('space-suggestion-insert') &&
          value
          ? value
          : undefined;
      }, 'Replacement decorations were not rendered');
      assert.ok(markup);
      assert.match(markup, /space-suggestion-delete[^>]*>标题/);
      await setDoc({ markdown: '# **标题**\n\n正文', suggestions: [] });
      markup = await until(async () => {
        const value = await html();
        return value.includes('<strong>标题</strong>') &&
          !value.includes('space-suggestion-') &&
          value
          ? value
          : undefined;
      }, 'Accepted content or decorations did not update');
      assert.ok(markup);
      assert.match(markup, /<h1[^>]*><strong>标题<\/strong><\/h1>/);
      await setDoc({ markdown: original, suggestions: [suggestion] });
      await until(
        async () => (await html()).includes('space-suggestion-delete'),
        'Second suggestion was not rendered',
      );
      await setDoc({ markdown: original, suggestions: [] });
      markup = await until(async () => {
        const value = await html();
        return !value.includes('space-suggestion-') ? value : undefined;
      }, 'Rejected suggestion decorations did not clear');
      assert.ok(markup);
      assert.match(markup, /<h1[^>]*>标题<\/h1>/);

      const source = '# 文档\n\n正文';
      const proposal = '## 下一步\n\n- 查看参考资料\n- 完成变更记录';
      await setDoc({
        markdown: source,
        suggestions: [
          {
            id: 2,
            status: 'pending',
            from: source.length,
            to: source.length,
            expected: '',
            replacement: proposal,
          },
        ],
      });
      markup = await until(async () => {
        const value = await html();
        return value.includes('space-suggestion-insert') && value.includes('查看参考资料')
          ? value
          : undefined;
      }, 'Multi-block insertion preview was not rendered');
      assert.ok(markup);
      assert.match(markup, /<h2[^>]*><span class=\"space-suggestion-insert\">下一步<\/span><\/h2>/);
      assert.match(markup, /<li[^>]*>[\s\S]*查看参考资料/);
      assert.doesNotMatch(
        markup.replace(/aria-label=\"[^\"]*\"/g, ''),
        /## 下一步|\n- 查看参考资料/,
      );
    } finally {
      socket?.close();
      if (chromeProcess && chromeProcess.exitCode === null) {
        chromeProcess.kill();
        await new Promise<void>((resolve) => chromeProcess?.once('exit', () => resolve()));
      }
      await rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
    }
  },
);
