import test from 'node:test';
import assert from 'node:assert/strict';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';
import { findDocumentTitle } from '../packages/document-title/index.ts';

const entry = `
  import React, {useRef} from 'react';
  import {createRoot} from 'react-dom/client';
  import {editorViewCtx} from '@milkdown/core';
  import {MarkdownEditor} from './packages/review-ui/src/markdown-editor.tsx';
  import {encodeDocumentTitle} from './packages/document-title/index.ts';

  window.__runTitleRoundTrip = async (name) => {
    const markdown = '# ' + encodeDocumentTitle(name) + '\\n\\nBody paragraph\\n\\nOther paragraph\\n';
    const root = document.createElement('div');
    root.className = 'space-paper';
    document.body.append(root);
    let editorRef = {current: null};
    let resolveReady;
    const ready = new Promise((resolve) => { resolveReady = resolve; });
    const App = () => (
      <MarkdownEditor
        markdown={markdown}
        editorRef={editorRef}
        onChange={() => {}}
        onEditorReady={() => resolveReady()}
        t={(key) => key}
      />
    );
    const mounted = createRoot(root);
    mounted.render(<App />);
    await Promise.race([ready, new Promise((resolve) => setTimeout(resolve, 3000))]);
    editorRef.current.editor.action((ctx) => {
      const view = ctx.get(editorViewCtx);
      let position = null;
      view.state.doc.descendants((node, offset) => {
        if (node.isText && node.text === 'Body paragraph') position = offset + node.nodeSize;
      });
      if (position !== null) view.dispatch(view.state.tr.insertText(' edited', position));
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    const saved = editorRef.current.getMarkdown();
    mounted.unmount();
    root.remove();
    return saved;
  };
`;

test(
  'plain-text title names survive an actual Markdown editor edit and save',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 60000 },
  async () => {
    await withBrowserPage(entry, async (page) => {
      await until(
        async () =>
          Boolean(await page.evaluate('typeof window.__runTitleRoundTrip === "function"')),
        'the editor probe did not load',
      );
      for (const name of [
        'Report #',
        'Report ##',
        '#',
        '*bold*',
        'Q4_plan #1',
        'a ~b~',
        'a\\b',
        'a\\*b',
        'a*b',
        '[link](https://x)',
      ]) {
        const saved = String(
          await page.evaluate(`window.__runTitleRoundTrip(${JSON.stringify(name)})`),
        );
        assert.equal(findDocumentTitle(saved)?.title, name, `${name} changed after editor save`);
        assert.match(saved, /Body paragraph edited/);
        assert.match(saved, /Other paragraph/);
      }
    });
  },
);
