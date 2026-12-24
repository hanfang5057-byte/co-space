import test from 'node:test';
import assert from 'node:assert/strict';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';

const firstRunEntry = String.raw`
  import React, { useState } from 'react';
  import { createRoot } from 'react-dom/client';
  import { SpaceApp } from './packages/review-ui/src/SpaceApp.tsx';
  import { en, translate, zh } from './packages/review-ui/src/locale.ts';
  import { createReviewApi } from './packages/adapter-contract/src/index.ts';
  import { createHostApi } from './packages/host-api/src/index.ts';
  import { ReviewKernel } from './packages/review-core/index.ts';
  import { IndexedDbReviewStorage } from './packages/storage-indexeddb/index.ts';

  const storage = new IndexedDbReviewStorage();
  const kernel = new ReviewKernel(storage);
  const host = createHostApi({ kernel });
  window.__host = host;
  window.__docId = null;
  window.__initCalls = 0;
  const request = async (method, args) => {
    if (method === 'initializeFirstRunSample') window.__initCalls += 1;
    return host.dispatch(method, args);
  };
  const adapter = {
    capabilities: { available: [] },
    reviewApi: createReviewApi({ request }),
    clipboard: { writeText: async () => {} },
    navigation: {
      getDocumentId: () => window.__docId,
      setDocumentId: (id) => { window.__docId = id; },
    },
  };
  let updateLanguage = () => {};
  function App() {
    const [language, setLanguage] = useState('zh');
    updateLanguage = setLanguage;
    const t = (key, vars) => translate(language === 'zh' ? zh : en, key, vars);
    return (
      <SpaceApp adapter={adapter} t={t} firstRunSampleLanguage={language} />
    );
  }
  let root = createRoot(document.getElementById('root'));
  window.__remount = () => {
    root.unmount();
    root = createRoot(document.getElementById('root'));
    root.render(<App />);
  };
  window.__setLanguage = (language) => updateLanguage(language);
  root.render(<App />);
`;

async function suggestionCount(page: { evaluate(expression: string): Promise<unknown> }) {
  return Number(await page.evaluate(`document.querySelectorAll('[data-suggestion-card]').length`));
}

test(
  'first run creates opens and keeps the sample as an ordinary editable document',
  {
    skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN',
    timeout: 60000,
  },
  async () => {
    await withBrowserPage(firstRunEntry, async (page) => {
      await until(
        () =>
          page.evaluate(
            `document.querySelectorAll('[data-suggestion-card]').length === 7 &&
             Boolean(document.querySelector('.space-paper')?.textContent?.includes('认识 CoSpace（示例）'))`,
          ),
        'the Chinese first-run sample did not open with seven suggestions',
      );
      assert.equal(await page.evaluate(`window.__initCalls`), 1);
      assert.equal(
        await page.evaluate(
          `document.querySelector('[data-suggestion-card]')?.textContent?.includes('CoSpace 示例') === true`,
        ),
        true,
        'pre-set suggestions must not be attributed to a live assistant',
      );

      await page.evaluate(
        `document.querySelector('[data-suggestion-card] button.is-accept').click()`,
      );
      await until(
        async () => (await suggestionCount(page)) === 6,
        'accepting the first sample suggestion did not settle it',
      );

      for (let remaining = 6; remaining > 0; remaining -= 1) {
        await page.evaluate(
          `document.querySelector('[data-suggestion-card] button.is-reject').click()`,
        );
        await until(
          async () => (await suggestionCount(page)) === remaining - 1,
          'rejecting a sample suggestion did not settle it',
        );
      }

      await page.evaluate(`document.querySelector('.space-mode-switch').click()`);
      await until(
        () => page.evaluate(`Boolean(document.querySelector('.ProseMirror p'))`),
        'the sample did not become editable after all suggestions were decided',
      );
      await page.evaluate(`
        (() => {
          const p = document.querySelector('.ProseMirror p');
          p.closest('.ProseMirror').focus();
          const range = document.createRange();
          range.selectNodeContents(p);
          range.collapse(false);
          const selection = getSelection();
          selection.removeAllRanges();
          selection.addRange(range);
          document.execCommand('insertText', false, ' 我补充的内容');
          return true;
        })()
      `);
      await until(
        () =>
          page.evaluate(
            `Boolean(document.querySelector('.ProseMirror')?.textContent?.includes('我补充的内容'))`,
          ),
        'editing the sample did not change the draft',
      );
      await page.evaluate(`document.querySelector('.space-mode-switch').click()`);
      await until(
        () =>
          page.evaluate(
            `!Boolean(document.querySelector('.ProseMirror')) &&
             Boolean(document.querySelector('.space-paper')?.textContent?.includes('我补充的内容'))`,
          ),
        'returning to review did not save the sample edit',
      );

      const saved = await page.evaluate(
        `window.__host.dispatch('readDocument', { docId: window.__docId }).then((doc) => JSON.stringify(doc))`,
      );
      assert.match(String(saved), /我补充的内容/);

      await page.evaluate(`window.__setLanguage('en')`);
      await until(
        () =>
          page.evaluate(
            `document.querySelector('.space-mode-switch-label')?.textContent === 'Review'`,
          ),
        'the interface language did not switch to English',
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(await page.evaluate(`window.__initCalls`), 1);
      assert.equal(
        await page.evaluate(
          `Boolean(document.querySelector('.space-paper')?.textContent?.includes('认识 CoSpace（示例）'))`,
        ),
        true,
        'switching language must not rebuild a sample the user has edited',
      );
      assert.equal(
        await page.evaluate(
          `document.querySelector('.space-paper')?.textContent?.includes('我补充的内容')`,
        ),
        true,
      );

      await page.evaluate(`window.__remount()`);
      await until(
        () =>
          page.evaluate(
            `Boolean(document.querySelector('.space-paper')?.textContent?.includes('我补充的内容')) &&
             window.__initCalls === 1`,
          ),
        'reopening the saved document did not restore the ordinary sample',
      );

      await page.evaluate(`(async () => {
        const tree = await window.__host.dispatch('getTreeSnapshot', {});
        await window.__host.dispatch('deleteDocument', {
          docId: window.__docId,
          baseTreeRevision: tree.treeRevision,
          operationId: 'surface-delete-sample',
        });
        window.__docId = null;
        window.__remount();
      })()`);
      await until(
        () => page.evaluate(`Boolean(document.querySelector('.space-home-empty'))`),
        'deleting the sample did not return to the empty home',
      );
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(await page.evaluate(`window.__initCalls`), 1);
      assert.equal(
        await page.evaluate(
          `window.__host.dispatch('listDocuments', {}).then((documents) => documents.length)`,
        ),
        0,
        'deleting the sample must not seed it again',
      );
    });
  },
);

const slowInitEntry = String.raw`
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { SpaceApp } from './packages/review-ui/src/SpaceApp.tsx';
  import { defaultT } from './packages/review-ui/src/locale.ts';
  import { createReviewApi } from './packages/adapter-contract/src/index.ts';
  import { createHostApi } from './packages/host-api/src/index.ts';
  import { ReviewKernel } from './packages/review-core/index.ts';
  import { IndexedDbReviewStorage } from './packages/storage-indexeddb/index.ts';

  const storage = new IndexedDbReviewStorage();
  const kernel = new ReviewKernel(storage);
  const host = createHostApi({ kernel });
  window.__host = host;
  let releaseInit;
  const blockedInit = new Promise((resolve) => { releaseInit = resolve; });
  window.__releaseInit = () => releaseInit();
  let hold = true;
  const request = async (method, args) => {
    if (method === 'initializeFirstRunSample' && hold) {
      hold = false;
      window.__initHeld = true;
      await blockedInit;
    }
    return host.dispatch(method, args);
  };
  const adapter = {
    capabilities: { available: [] },
    reviewApi: createReviewApi({ request }),
    clipboard: { writeText: async () => {} },
    navigation: {
      getDocumentId: () => null,
      setDocumentId: (id) => { window.__docId = id; },
    },
  };
  createRoot(document.getElementById('root')).render(
    <SpaceApp adapter={adapter} t={defaultT} firstRunSampleLanguage="zh" />
  );
`;

test(
  'a user document opened while first-run initialization is in flight wins the focus',
  {
    skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN',
    timeout: 30000,
  },
  async () => {
    await withBrowserPage(slowInitEntry, async (page) => {
      await until(
        () => page.evaluate(`Boolean(document.querySelector('.space-home-new'))`),
        'the empty home did not render',
      );
      await until(
        () => page.evaluate(`window.__initHeld === true`),
        'the blocked first-run initialization did not start',
      );
      await page.evaluate(`document.querySelector('.space-home-new').click()`);
      await until(
        () =>
          page.evaluate(
            `Boolean(window.__docId) && Boolean(document.querySelector('.ProseMirror'))`,
          ),
        'the user document did not open',
      );
      const userDocumentId = String(await page.evaluate(`window.__docId`));
      await page.evaluate(`window.__releaseInit()`);
      await new Promise((resolve) => setTimeout(resolve, 500));
      assert.equal(
        await page.evaluate(`window.__docId`),
        userDocumentId,
        'the late first-run result must not replace the user document',
      );
      const documents = await page.evaluate(
        `window.__host.dispatch('listDocuments', {}).then((items) => JSON.stringify(items))`,
      );
      const parsed = JSON.parse(String(documents));
      assert.equal(parsed.length, 1);
      assert.notEqual(parsed[0].title, '认识 CoSpace（示例）');
      assert.equal(
        await page.evaluate(`document.body.textContent.includes('认识 CoSpace（示例）')`),
        false,
      );
    });
  },
);
