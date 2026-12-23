import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';

/**
 * A save that was in flight when the user switched documents must never be
 * applied to the document now on screen, and it must never write the other
 * document's content. The hook keeps one edit session per document and compares
 * it by identity after the response arrives.
 */
test(
  'a save that outlives its document does not touch the next one',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 30000 },
  async () => {
    const entry = `
      import React, {useState} from 'react';
      import {createRoot} from 'react-dom/client';
      import {useSpaceReview} from './packages/review-ui/src/SpaceApp.tsx';
      const documents = {
        'doc-1': {id: 'doc-1', title: 'One', content: 'first body', version: 0, revision: 1, suggestions: [], comments: []},
        'doc-2': {id: 'doc-2', title: 'Two', content: 'second body', version: 0, revision: 1, suggestions: [], comments: []},
      };
      window.__updates = [];
      window.__resolveUpdate = null;
      const api = async (method, args) => {
        if (method === 'readDocument') return JSON.parse(JSON.stringify(documents[args.docId]));
        if (method === 'listDocuments')
          return {documents: Object.values(documents).map((item) => ({id: item.id, title: item.title, revision: item.revision})), treeRevision: 1};
        if (method === 'updateDocument') {
          window.__updates.push(args);
          await new Promise((resolve) => { window.__resolveUpdate = resolve; });
          return {version: 1};
        }
        return {};
      };
      const adapter = {capabilities: {available: []}, conversation: {}, clipboard: {}};
      function App() {
        const [docId, setDocId] = useState('doc-1');
        window.__setDocId = setDocId;
        const review = useSpaceReview(api, docId, null, (key) => key, adapter, null);
        window.__review = review;
        return null;
      }
      createRoot(document.getElementById('root')).render(<App/>);
    `;
    await withBrowserPage(entry, async (page) => {
      const loaded = async (id: string) =>
        Boolean(
          await page.evaluate(
            `Boolean(window.__review && window.__review.doc && window.__review.doc.id === '${id}')`,
          ),
        );
      try {
        await until(() => loaded('doc-1'), 'the first document did not load');
      } catch (error) {
        console.error(
          'diagnostics:',
          await page.evaluate(
            'JSON.stringify({review: typeof window.__review, errors: window.__errors})',
          ),
        );
        throw error;
      }

      // Start an edit and a save; the fake host holds the response open.
      await page.evaluate(`window.__review.startEditing()`);
      await page.evaluate(
        `window.__review.editorRef.current = {getMarkdown: () => 'edited first body'}`,
      );
      await page.evaluate(`window.oldReview=window.__review;window.__review.markEditDirty()`);
      await page.evaluate(`void window.__review.persistEdit().catch(() => {})`);
      await until(
        async () => Number(await page.evaluate('window.__updates.length')) === 1,
        'the save never reached the host',
      );
      const update = (await page.evaluate('JSON.stringify(window.__updates[0])')) as string;
      assert.equal(JSON.parse(update).docId, 'doc-1');

      // Switch before the host answers, then let the old save finish.
      await page.evaluate(`window.__setDocId('doc-2')`);
      await until(() => loaded('doc-2'), 'the second document did not load');
      await page.evaluate(`window.__resolveUpdate({version: 1})`);
      await new Promise((resolve) => setTimeout(resolve, 300));

      assert.equal(await page.evaluate('window.__review.doc.id'), 'doc-2');
      assert.equal(await page.evaluate('window.__review.doc.content'), 'second body');
      assert.equal(
        await page.evaluate('window.__updates.length'),
        1,
        'the late save must not write again',
      );
      assert.equal(await page.evaluate('window.__review.editing'), false);
      assert.equal(await page.evaluate('window.__review.editDirty'), false);
      await page.evaluate('window.__review.startEditing();true');
      await until(
        async () => Boolean(await page.evaluate('window.__review.editing')),
        'second draft',
      );
      await page.evaluate(
        "window.oldReview.onInputPending();window.oldReview.markEditDirty('late delivery');true",
      );
      assert.equal(await page.evaluate('window.__review.editInitialContent'), 'second body');
      assert.equal(await page.evaluate('window.__review.editDirty'), false);
    });
  },
);
