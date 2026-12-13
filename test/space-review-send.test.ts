import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';

/**
 * A double click on "send" must prompt the Agent once. The dialog closes on the
 * first click and the toolbar button only re-renders later, so two calls can
 * reach the hook; the hook owns the guard because it is the only layer that sees
 * the whole operation.
 */
test(
  'a double click on send prompts the conversation once',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 30000 },
  async () => {
    const entry = `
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
    `;
    await withBrowserPage(entry, async (page) => {
      try {
        await until(
          async () =>
            Boolean(
              await page.evaluate(
                'Boolean(window.__review && window.__review.doc && window.__review.comments.length)',
              ),
            ),
          'The review hook did not load the document',
        );
      } catch (error) {
        const diagnostics = await page.evaluate(
          'JSON.stringify({review: typeof window.__review, error: window.__review && window.__review.error, errors: window.__errors})',
        );
        console.error('diagnostics:', diagnostics);
        throw error;
      }

      // Both calls run before React can re-render the disabled button.
      await page.evaluate(`window.__review.send('current'); window.__review.send('current')`);
      await until(
        async () => Number(await page.evaluate('window.__sendCalls')) >= 1,
        'the conversation was never called',
      );
      // Give the second call the chance to arrive before counting.
      await new Promise((resolve) => setTimeout(resolve, 300));
      const calls = await page.evaluate('window.__sendCalls');
      assert.equal(calls, 1, 'the conversation must be asked to process the comments once');
    });
  },
);
