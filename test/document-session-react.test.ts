import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';

/**
 * Strict Mode runs every effect setup, cleanup and setup again. The controller
 * owned by the hook must release the first subscription and leave exactly one
 * live subscription and one user action path; unmount must release the rest.
 */
test(
  'Strict Mode keeps one change subscription and does not duplicate a user action',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 30000 },
  async () => {
    const entry = `
      import React, {StrictMode} from 'react';
      import {createRoot} from 'react-dom/client';
      import {useSpaceReview} from './packages/review-ui/src/SpaceApp.tsx';
      const documentState = {
        id: 'doc-1',
        title: 'Strict Mode',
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
      window.__subs = new Set();
      window.__reads = 0;
      window.__sends = 0;
      window.__sent = false;
      const request = async (method, args) => {
        if (method === 'readDocument') {
          window.__reads += 1;
          const copy = structuredClone(documentState);
          if (window.__sent) copy.comments[0].status = 'sent';
          return copy;
        }
        if (method === 'getDocumentSummaries')
          return [{id: 'doc-1', title: 'Strict Mode', version: 0, revision: 1, createdAt: null, updatedAt: null}];
        if (method === 'getTreeSnapshot')
          return {treeRevision: 1, documents: [{id: 'doc-1', title: 'Strict Mode', version: 0, revision: 1, createdAt: null, updatedAt: null}], nodes: []};
        if (method === 'updateDocument')
          return {id: 'doc-1', version: args.baseVersion + 1, content: args.content};
        if (method === 'decide')
          return {id: args.suggestionId, status: 'accepted', version: 0};
        if (method === 'createComment') return {};
        if (method === 'deleteComment') return {docId: args.docId, deleted: true};
        return {};
      };
      const reviewApi = {
        version: 1,
        request,
        subscribeChanges(listener, onStatus) {
          window.__subs.add(listener);
          onStatus?.('connected');
          return () => window.__subs.delete(listener);
        },
      };
      const adapter = {
        capabilities: {available: ['conversation.send', 'documents.changes.subscribe']},
        reviewApi,
        conversation: {
          canCreate: false,
          send: async (request) => {
            window.__sends += 1;
            window.__sent = true;
            return {requestId: request.requestId, status: 'sent', conversationId: 'session-1'};
          },
        },
        clipboard: {},
      };
      function App() {
        const review = useSpaceReview(request, 'doc-1', 'session-1', (key) => key, adapter, null, {
          changeSync: true,
        });
        window.__review = review;
        return null;
      }
      window.__root = createRoot(document.getElementById('root'));
      window.__root.render(
        <StrictMode>
          <App />
        </StrictMode>,
      );
    `;
    await withBrowserPage(entry, async (page) => {
      try {
        await until(
          async () =>
            Boolean(
              await page.evaluate(
                'Boolean(window.__review && window.__review.doc && window.__review.comments.length === 1)',
              ),
            ),
          'the strict-mode review did not load',
        );
        await until(
          async () => Number(await page.evaluate('window.__subs.size')) === 1,
          'Strict Mode left a duplicate change subscription',
        );
        const readsAfterMount = Number(await page.evaluate('window.__reads'));
        assert.ok(readsAfterMount >= 1);
        await page.evaluate(`window.__review.send('current')`);
        await until(
          async () => Number(await page.evaluate('window.__sends')) === 1,
          'the send action did not reach the conversation once',
        );
        await until(
          async () => String(await page.evaluate('window.__review.comments[0]?.status')) === 'sent',
          'the sent state did not reach the review',
        );
        assert.equal(await page.evaluate('window.__sends'), 1);
        assert.equal(
          await page.evaluate('window.__subs.size'),
          1,
          'user actions must not create another subscription',
        );
        await page.evaluate('window.__root.unmount()');
        await until(
          async () => Number(await page.evaluate('window.__subs.size')) === 0,
          'unmount did not release the change subscription',
        );
      } catch (error) {
        console.error(
          'diagnostics:',
          await page.evaluate(
            'JSON.stringify({review: typeof window.__review, error: window.__review && window.__review.error, subs: window.__subs && window.__subs.size, sends: window.__sends, errors: window.__errors})',
          ),
        );
        throw error;
      }
    });
  },
);
