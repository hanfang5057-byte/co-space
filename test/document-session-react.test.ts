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

test(
  'a committed comment with a failed refresh keeps its success result and reports a separate sync error',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 30000 },
  async () => {
    const entry = `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {useSpaceReview} from './packages/review-ui/src/SpaceApp.tsx';
      const documentState = {
        id: 'doc-1',
        title: 'Sync failure',
        content: 'hello world',
        version: 0,
        revision: 1,
        suggestions: [],
        comments: [],
      };
      let reads = 0;
      const request = async (method, args) => {
        if (method === 'readDocument') {
          reads += 1;
          if (reads > 1)
            throw Object.assign(new Error('refresh failed'), {code: 'REQUEST_FAILED'});
          return structuredClone(documentState);
        }
        if (method === 'createComment') {
          return {
            id: 'comment-1',
            docId: args.docId,
            quote: args.quote,
            body: args.body,
            anchor: args.anchor,
            status: 'pending',
          };
        }
        return {};
      };
      const adapter = {capabilities: {available: []}, conversation: {}, clipboard: {}};
      function App() {
        const review = useSpaceReview(request, 'doc-1', null, (key) => key, adapter, null);
        window.__review = review;
        return null;
      }
      createRoot(document.getElementById('root')).render(<App/>);
    `;
    await withBrowserPage(entry, async (page) => {
      await until(
        async () => Boolean(await page.evaluate('Boolean(window.__review && window.__review.doc)')),
        'the review did not load',
      );
      await page.evaluate(`(() => {
        window.__review.setSelection({quote: 'hello', from: 0, to: 5, version: 0});
        window.__review.setDraft('check this');
      })()`);
      await until(
        async () =>
          Boolean(
            await page.evaluate(
              `Boolean(window.__review.selection) && window.__review.draft === 'check this'`,
            ),
          ),
        'the comment composer state did not update',
      );
      const created = (await page.evaluate('window.__review.addComment()')) as {
        id?: string;
      } | null;
      assert.equal(created?.id, 'comment-1');
      const state = JSON.parse(
        String(
          await page.evaluate(
            'JSON.stringify({draft: window.__review.draft, activeComment: window.__review.activeComment, error: window.__review.error, syncError: window.__review.syncError})',
          ),
        ),
      ) as { draft: string; activeComment: string | null; error: string; syncError: string };
      assert.equal(state.draft, '', 'the committed comment clears the composer draft');
      assert.equal(state.activeComment, 'comment-1');
      assert.equal(state.error, '', 'a sync failure is not a failed comment mutation');
      assert.match(state.syncError, /^error\.syncFailed /);
    });
  },
);
