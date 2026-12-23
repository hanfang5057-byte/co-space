import test from 'node:test';
import assert from 'node:assert/strict';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';

async function clickText(
  page: { evaluate(expression: string): Promise<unknown> },
  selector: string,
  text: string,
) {
  const clicked = await page.evaluate(`(() => {
    const target = [...document.querySelectorAll(${JSON.stringify(selector)})].find((item) => item.textContent === ${JSON.stringify(text)});
    if (!target) return false;
    target.click();
    return true;
  })()`);
  assert.equal(clicked, true, `missing clickable control: ${selector} ${text}`);
}

const entry = `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {SpaceDocumentView} from './packages/review-ui/src/SpaceDocumentView.tsx';
  import {useSpaceReview} from './packages/review-ui/src/use-space-review.ts';
  import {IndexedDbReviewStorage} from './packages/storage-indexeddb/index.ts';
  import {ReviewKernel} from './packages/review-core/index.ts';
  import {createHostApi} from './packages/host-api/src/index.ts';
  import {createReviewApi} from './packages/adapter-contract/src/index.ts';

  window.__failRead = false;
  window.__copied = null;
  const kernel = new ReviewKernel(new IndexedDbReviewStorage());
  const other = new ReviewKernel(new IndexedDbReviewStorage());
  const host = createHostApi({
    kernel,
    prompt: async () => ({accepted: true}),
    resolveTarget: async () => ({sessionId: 'session-1'}),
  });
  window.__host = host;
  window.__other = other;
  const request = async (method, args) => {
    if (method === 'readDocument' && window.__failRead)
      throw Object.assign(new Error('offline'), {code: 'REQUEST_FAILED'});
    return host.dispatch(method, args);
  };
  (async () => {
    const created = await host.dispatch('createDocument', {
      content: 'original body', operationId: 'real-draft-create',
    });
    window.__docId = created.id;
    const reviewApi = createReviewApi({request});
    const adapter = {
      capabilities: {available: ['clipboard.write']},
      reviewApi,
      conversation: {},
      clipboard: {writeText: async (text) => { window.__copied = text; }},
      navigation: {
        getDocumentId: () => created.id,
        setDocumentId: () => {},
        subscribeDocumentId: () => () => {},
      },
      identity: {getCurrentUser: async () => null},
    };
    const t = (key, vars) => vars ? key + ':' + JSON.stringify(vars) : key;
    function App() {
      const review = useSpaceReview(request, created.id, null, t, adapter, null);
      window.__review = review;
      return (
        <SpaceDocumentView
          review={review}
          docId={created.id}
          user={null}
          adapter={adapter}
          sessionId={null}
          t={t}
        />
      );
    }
    createRoot(document.getElementById('root')).render(<App />);
  })().catch((error) => {
    window.__errors.push(String(error && error.stack || error));
  });
`;

test(
  'real IndexedDB storage keeps the draft through failed/missing remote reads and explicit discard',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 60000 },
  async () => {
    await withBrowserPage(entry, async (page) => {
      await until(
        async () => Boolean(await page.evaluate('Boolean(window.__review && window.__review.doc)')),
        'the document did not load',
      );
      await page.evaluate(`window.__review.startEditing()`);
      await until(
        async () => (await page.evaluate('window.__review.editing')) === true,
        'editing did not start',
      );
      await page.evaluate(`window.__review.markEditDirty('local draft to keep')`);

      // A failed refresh surfaces the separate remote-unavailable state and keeps the draft.
      await page.evaluate('window.__failRead = true');
      await page.evaluate(`window.__review.reload(window.__docId).catch(() => null)`);
      await until(
        async () =>
          String(
            await page.evaluate(
              `document.querySelector('.space-remote-change')?.textContent || ''`,
            ),
          ).includes('edit.remoteUnavailable'),
        'the failed remote read did not surface in the editor',
      );
      assert.equal(
        await page.evaluate('window.__review.editInitialContent'),
        'local draft to keep',
      );

      // Copy uses the full local draft while the remote is unavailable.
      await clickText(page, '.space-remote-change button', 'edit.copyDraft');
      await until(
        async () =>
          String((await page.evaluate('window.__copied')) ?? '').trim() === 'local draft to keep',
        'the full local draft was not copied',
      );

      // Retry recovers a newer remote snapshot without discarding the draft.
      await page.evaluate(`(async () => {
        const doc = await window.__other.readDocument(window.__docId);
        await window.__other.updateContent({docId: window.__docId, baseVersion: doc.version, content: 'remote body', operationId: 'other-window-edit'});
      })()`);
      await page.evaluate('window.__failRead = false');
      await page.evaluate(
        `[...document.querySelectorAll('.space-remote-change button')].find(item=>item.textContent==='edit.retryLoad').focus();true`,
      );
      await page.pressEnter();
      await until(
        async () =>
          String(
            await page.evaluate(
              `document.querySelector('.space-remote-change')?.textContent || ''`,
            ),
          ).includes('edit.remoteChanged'),
        'retrying the remote read did not recover the comparison state',
      );
      assert.equal(
        await page.evaluate("document.activeElement.matches('.space-save-trigger')"),
        true,
      );
      assert.equal(
        await page.evaluate('window.__review.editInitialContent'),
        'local draft to keep',
      );

      // Another window deletes the document; the UI keeps the local text.
      await page.evaluate(`(async () => {
        const tree = await window.__other.readTree();
        await window.__other.deleteDocument({docId: window.__docId, baseTreeRevision: tree.treeRevision, operationId: 'other-window-delete'});
      })()`);
      await page.evaluate(`window.__review.reload(window.__docId).catch(() => null)`);
      await until(
        async () =>
          String(
            await page.evaluate(
              `document.querySelector('.space-remote-change')?.textContent || ''`,
            ),
          ).includes('edit.remoteDeleted'),
        'the deleted remote document did not surface in the editor',
      );
      assert.equal(
        await page.evaluate('window.__review.editInitialContent'),
        'local draft to keep',
      );
      assert.equal(await page.evaluate('window.__review.editDirty'), true);

      // Discarding requires explicit confirmation and cancelling keeps the draft.
      await clickText(page, '.space-remote-change button', 'edit.discardDraft');
      await until(
        async () =>
          Boolean(
            await page.evaluate(`Boolean(document.querySelector('.space-discard-draft-dialog'))`),
          ),
        'discarding the draft did not ask for confirmation',
      );
      await clickText(
        page,
        '.space-discard-draft-dialog .space-dialog-actions button',
        'home.cancel',
      );
      await until(
        async () =>
          !(await page.evaluate(`Boolean(document.querySelector('.space-discard-draft-dialog'))`)),
        'the discard confirmation did not cancel',
      );
      assert.equal(
        await page.evaluate('window.__review.editInitialContent'),
        'local draft to keep',
      );

      await clickText(page, '.space-remote-change button', 'edit.discardDraft');
      await until(
        async () =>
          Boolean(
            await page.evaluate(`Boolean(document.querySelector('.space-discard-draft-dialog'))`),
          ),
        'discarding the draft did not ask for confirmation again',
      );
      await clickText(
        page,
        '.space-discard-draft-dialog .space-dialog-actions button',
        'edit.discardConfirmAction',
      );
      await until(
        async () => (await page.evaluate('window.__review.editing')) === false,
        'the confirmed discard did not close the draft',
      );
      assert.equal(await page.evaluate('window.__review.editDirty'), false);
    });
  },
);
