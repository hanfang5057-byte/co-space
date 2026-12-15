import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chromeBinary, until, withBrowserPage, type BrowserPage } from './support/browser.ts';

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

const sendControlEntry = `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {useSpaceReview} from './packages/review-ui/src/SpaceApp.tsx';
  import {ReviewSendButton} from './packages/review-ui/src/ReviewControls.tsx';
  import {SpaceAlertDialog} from './packages/review-ui/src/SpaceDialog.tsx';
  const documentState = {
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
  window.__sends = [];
  window.__outcome = 'sent';
  const api = async (method) => {
    if (method === 'readDocument') return structuredClone(documentState);
    if (method === 'listDocuments')
      return {documents: [{id: 'doc-1', title: 'Behaviour', revision: documentState.revision}], treeRevision: 1};
    return {};
  };
  const adapter = {
    capabilities: {available: ['conversation.send']},
    conversation: {
      canCreate: false,
      send: async (request) => {
        window.__sends.push(structuredClone(request));
        if (window.__outcome === 'error')
          throw Object.assign(new Error('conversation unavailable'), {code: 'UNAVAILABLE'});
        const status = window.__outcome === 'unknown' ? 'unknown' : 'sent';
        documentState.comments[0].status = status;
        documentState.revision += 1;
        return {requestId: request.requestId, status, conversationId: 'session-1'};
      },
    },
    clipboard: {},
  };
  function App() {
    const review = useSpaceReview(api, 'doc-1', 'session-1', (key) => key, adapter, null);
    window.__review = review;
    return (
      <>
        <ReviewSendButton review={review} sessionId="session-1" adapter={adapter} t={(key) => key} />
        <SpaceAlertDialog
          open={Boolean(review.error)}
          title="dialog.errorTitle"
          description={review.error}
          closeLabel="dialog.close"
          confirmLabel="dialog.dismiss"
          onClose={review.dismissError}
        />
        <output id="comment-status">{review.comments.map((item) => item.status).join(',')}</output>
      </>
    );
  }
  createRoot(document.getElementById('root')).render(<App/>);
`;

async function click(page: BrowserPage, selector: string): Promise<void> {
  const clicked = await page.evaluate(`(() => {
    const target = document.querySelector(${JSON.stringify(selector)});
    if (!target) return false;
    target.click();
    return true;
  })()`);
  assert.equal(clicked, true, `missing clickable control: ${selector}`);
}

async function waitForSendControl(page: BrowserPage): Promise<void> {
  try {
    await until(
      async () =>
        Boolean(
          await page.evaluate(
            `Boolean(window.__review && window.__review.doc) && Boolean(document.querySelector('.space-send'))`,
          ),
        ),
      'the send control did not load',
    );
  } catch (error) {
    console.error(
      'diagnostics:',
      await page.evaluate(
        'JSON.stringify({review: typeof window.__review, error: window.__review && window.__review.error, errors: window.__errors})',
      ),
    );
    throw error;
  }
}

async function openSendDialog(page: BrowserPage): Promise<void> {
  await click(page, '.space-send');
  await until(
    async () =>
      Boolean(await page.evaluate(`Boolean(document.querySelector('.space-send-dialog'))`)),
    'the send confirmation did not open',
  );
}

async function sendCount(page: BrowserPage): Promise<number> {
  return Number(await page.evaluate('window.__sends.length'));
}

async function commentStatus(page: BrowserPage): Promise<string> {
  return String(await page.evaluate(`window.__review.comments[0]?.status || ''`));
}

test(
  'the send control requires confirmation and posts the selected session and comments once',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 30000 },
  async () => {
    await withBrowserPage(sendControlEntry, async (page) => {
      await waitForSendControl(page);
      await openSendDialog(page);
      assert.equal(await sendCount(page), 0, 'opening the confirmation must not send');
      await page.evaluate(`(() => {
        const button = Array.from(
          document.querySelectorAll('.space-send-dialog .space-dialog-actions button'),
        ).find((item) => item.textContent === 'comment.cancel');
        if (!button) return false;
        button.click();
        return true;
      })()`);
      await until(
        async () => !(await page.evaluate(`Boolean(document.querySelector('.space-send-dialog'))`)),
        'the send confirmation did not close on cancel',
      );
      assert.equal(await sendCount(page), 0, 'cancelling must not send');

      await openSendDialog(page);
      const doubleClicked = await page.evaluate(`(() => {
        const button = document.querySelector(
          '.space-send-dialog .space-dialog-actions .is-primary',
        );
        if (!button) return false;
        button.click();
        button.click();
        return true;
      })()`);
      assert.equal(doubleClicked, true, 'the confirm control must be clickable');
      await until(async () => (await sendCount(page)) >= 1, 'the conversation was never called');
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(await sendCount(page), 1, 'the confirm control must post the request once');
      const sent = JSON.parse(String(await page.evaluate('JSON.stringify(window.__sends[0])')));
      assert.equal(sent.intent, 'process-comments');
      assert.equal(sent.documentId, 'doc-1');
      assert.deepEqual(sent.commentIds, ['comment-1']);
      assert.equal(sent.conversationId, 'session-1');
      assert.equal(typeof sent.requestId, 'string');
      assert.ok(sent.requestId.length > 0, 'the request must carry its operation ID');
      await until(
        async () => (await commentStatus(page)) === 'sent',
        'the persisted sent state did not reach the review',
      );
      assert.equal(
        await page.evaluate(`document.querySelector('#comment-status')?.textContent`),
        'sent',
      );
      assert.equal(
        await page.evaluate(`document.querySelector('.space-send') === null`),
        true,
        'the control must disappear after the last pending comment is sent',
      );
    });
  },
);

test(
  'a failed send stays visible and is retried only after confirmation again',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 30000 },
  async () => {
    await withBrowserPage(sendControlEntry, async (page) => {
      await waitForSendControl(page);
      await page.evaluate(`window.__outcome = 'error'`);
      await openSendDialog(page);
      await click(page, '.space-send-dialog .space-dialog-actions .is-primary');
      await until(async () => (await sendCount(page)) === 1, 'the failed send was not attempted');
      await until(
        async () => Boolean(await page.evaluate('window.__review.error')),
        'the failed send did not surface an error',
      );
      await until(
        async () => (await page.evaluate('window.__review.busy')) === false,
        'the failed send did not settle',
      );
      const errorText = String(await page.evaluate('window.__review.error'));
      assert.ok(errorText.length > 0, 'the failed send must record a visible error');
      const alert = String(
        await page.evaluate(
          `document.querySelector('.space-alert-dialog [role="alert"]')?.textContent || ''`,
        ),
      );
      assert.equal(alert, errorText, 'the failure must be visible in the shared alert');
      assert.equal(await commentStatus(page), 'pending', 'the pending comment must remain');
      assert.equal(
        await page.evaluate(
          `Boolean(document.querySelector('.space-send') && !document.querySelector('.space-send').disabled)`,
        ),
        true,
        'the send control must remain usable for an explicit retry',
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(await sendCount(page), 1, 'a failed send must not be retried automatically');

      await click(page, '.space-alert-dialog .space-dialog-actions .is-primary');
      await until(
        async () =>
          !(await page.evaluate(`Boolean(document.querySelector('.space-alert-dialog'))`)),
        'the error alert did not close',
      );
      await page.evaluate(`window.__outcome = 'sent'`);
      await openSendDialog(page);
      await click(page, '.space-send-dialog .space-dialog-actions .is-primary');
      await until(async () => (await sendCount(page)) === 2, 'the explicit retry was not sent');
      await until(
        async () => (await commentStatus(page)) === 'sent',
        'the explicit retry did not persist the sent state',
      );
    });
  },
);

test(
  'an uncertain send stays pending and is retried only explicitly',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 30000 },
  async () => {
    await withBrowserPage(sendControlEntry, async (page) => {
      await waitForSendControl(page);
      await page.evaluate(`window.__outcome = 'unknown'`);
      await openSendDialog(page);
      await click(page, '.space-send-dialog .space-dialog-actions .is-primary');
      await until(
        async () => (await sendCount(page)) === 1,
        'the uncertain send was not attempted',
      );
      await until(
        async () => (await commentStatus(page)) === 'unknown',
        'the uncertain result did not reach the review',
      );
      assert.equal(
        await page.evaluate('window.__review.error'),
        '',
        'an uncertain result must not be reported as a definite failure',
      );
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(
        await sendCount(page),
        1,
        'an uncertain result must not be resent automatically',
      );
      assert.equal(
        await page.evaluate(`Boolean(document.querySelector('.space-send'))`),
        true,
        'the uncertain comment must remain available for an explicit retry',
      );

      await openSendDialog(page);
      const warning = String(
        await page.evaluate(`document.querySelector('.space-send-warning')?.textContent || ''`),
      );
      assert.match(warning, /send\.unknownWarning/, 'the retry dialog must warn about uncertainty');
      await page.evaluate(`window.__outcome = 'sent'`);
      await click(page, '.space-send-dialog .space-dialog-actions .is-primary');
      await until(async () => (await sendCount(page)) === 2, 'the explicit retry was not sent');
      await until(
        async () => (await commentStatus(page)) === 'sent',
        'the explicit retry did not persist the sent state',
      );
    });
  },
);
