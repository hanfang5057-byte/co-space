import test from 'node:test';
import assert from 'node:assert/strict';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';

const firstRunEntry = String.raw`
  import React, { useState } from 'react';
  import { createRoot } from 'react-dom/client';
  import { SpaceApp } from './packages/review-ui/src/SpaceApp.tsx';

  window.__sampleState = { offered: false, marks: 0, methods: [] };
  const emptyTree = { documents: [], nodes: [], treeRevision: 0 };
  const api = async (method) => {
    window.__sampleState.methods.push(method);
    if (method === 'getTreeSnapshot') return structuredClone(emptyTree);
    if (method === 'listDocuments' || method === 'getDocumentSummaries') return [];
    throw new Error('unexpected real workspace call: ' + method);
  };
  const adapter = {
    capabilities: { available: [], declared: [], id: 'test', version: '1', contractVersion: 2 },
    reviewApi: { version: 1, request: api },
    sampleOnboarding: {
      sampleOffered: () => window.__sampleState.offered,
      markSampleOffered: () => {
        window.__sampleState.offered = true;
        window.__sampleState.marks += 1;
      },
    },
    navigation: { getDocumentId: () => null, setDocumentId: () => {} },
  };
  let setLanguage = () => {};
  function App() {
    const [language, updateLanguage] = useState('zh');
    setLanguage = updateLanguage;
    return <SpaceApp adapter={adapter} language={language} t={(key) => key} />;
  }
  let root = createRoot(document.getElementById('root'));
  root.render(<App />);
  window.__setLanguage = (language) => setLanguage(language);
  window.__remount = () => {
    root.unmount();
    root = createRoot(document.getElementById('root'));
    root.render(<App />);
  };
`;

test(
  'a new profile gets a disposable bilingual sample with many real decisions',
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
             Boolean(document.body.textContent?.includes('认识 CoSpace'))`,
          ),
        'the Chinese sample document did not open with seven suggestions',
      );
      assert.equal(
        await page.evaluate(
          `Boolean(document.body.textContent?.includes('sample.suggestionAuthor'))`,
        ),
        true,
        'sample suggestions must be attributed to the sample, not to a live assistant',
      );

      await page.evaluate(
        `document.querySelector('[data-suggestion-card] button[aria-label="action.accept"]').click()`,
      );
      await until(
        () =>
          page.evaluate(
            `document.querySelectorAll('[data-suggestion-card]').length === 6 &&
             Boolean(document.querySelector('.space-paper')?.textContent?.includes('每条建议都会标明要替换的原文和拟改后的内容。'))`,
          ),
        'accepting the first sample suggestion did not update only the sample text',
      );

      await page.evaluate(
        `document.querySelector('[data-suggestion-card] button[aria-label="action.reject"]').click()`,
      );
      await until(
        () => page.evaluate(`document.querySelectorAll('[data-suggestion-card]').length === 5`),
        'rejecting a sample suggestion did not settle it',
      );

      assert.deepEqual(
        await page.evaluate(`window.__sampleState.methods`),
        ['getTreeSnapshot', 'getTreeSnapshot'],
        'the real workspace must not receive sample decisions or edits',
      );

      await page.evaluate(`window.__setLanguage('en')`);
      await until(
        () =>
          page.evaluate(
            `document.querySelectorAll('[data-suggestion-card]').length === 7 &&
             Boolean(document.body.textContent?.includes('Getting to know CoSpace')) &&
             !Boolean(document.body.textContent?.includes('认识 CoSpace'))`,
          ),
        'changing the selected language did not rebuild the whole sample in English',
      );

      await page.evaluate(`document.querySelector('[data-sample-exit]').click()`);
      await until(
        () =>
          page.evaluate(
            `Boolean(document.querySelector('[data-sample-open]')) &&
             !Boolean(document.querySelector('.space-sample-banner'))`,
          ),
        'leaving the sample did not return to the empty workspace with a manual entry',
      );
      assert.equal(await page.evaluate(`window.__sampleState.offered`), true);

      await page.evaluate(`window.__remount()`);
      await new Promise((resolve) => setTimeout(resolve, 300));
      assert.equal(
        await page.evaluate(`Boolean(document.querySelector('.space-sample-banner'))`),
        false,
        'the sample must not reopen automatically for the same profile',
      );
      assert.equal(
        await page.evaluate(`Boolean(document.querySelector('[data-sample-open]'))`),
        true,
        'the sample must remain available from the empty workspace',
      );

      await page.evaluate(`document.querySelector('[data-sample-open]').click()`);
      await until(
        () =>
          page.evaluate(
            `document.querySelectorAll('[data-suggestion-card]').length === 7 &&
             Boolean(document.body.textContent?.includes('认识 CoSpace'))`,
          ),
        'choosing the sample again did not start a fresh experience',
      );
      assert.equal(await page.evaluate(`window.__sampleState.marks`), 1);
    });
  },
);

const existingProfileEntry = String.raw`
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { SpaceApp } from './packages/review-ui/src/SpaceApp.tsx';

  window.__marks = 0;
  const documents = [{ id: 'existing', title: 'My notes', revision: 1 }];
  const tree = {
    documents,
    nodes: [{
      id: 'document:existing', kind: 'document', documentId: 'existing',
      parentId: null, sortOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    }],
    treeRevision: 1,
  };
  const adapter = {
    capabilities: { available: [] },
    reviewApi: {
      version: 1,
      request: async (method) => {
        if (method === 'getTreeSnapshot') return structuredClone(tree);
        if (method === 'listDocuments' || method === 'getDocumentSummaries') return structuredClone(documents);
        if (method === 'readDocument') return {
          id: 'existing', title: 'My notes', content: '# My notes', version: 0,
          revision: 1, suggestions: [], comments: [],
        };
        if (method === 'listSuggestions' || method === 'listComments') return [];
        return {};
      },
    },
    sampleOnboarding: {
      sampleOffered: () => false,
      markSampleOffered: () => { window.__marks += 1; },
    },
    navigation: { getDocumentId: () => null, setDocumentId: () => {} },
  };
  createRoot(document.getElementById('root')).render(
    <SpaceApp adapter={adapter} language="zh" t={(key) => key} />
  );
`;

test(
  'an existing workspace is never replaced by the sample',
  {
    skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN',
    timeout: 30000,
  },
  async () => {
    await withBrowserPage(existingProfileEntry, async (page) => {
      await until(
        () =>
          page.evaluate(
            `Boolean(document.body.textContent?.includes('My notes')) &&
             Boolean(document.querySelector('.space-tree-label'))`,
          ),
        'the existing workspace did not render',
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(
        await page.evaluate(`Boolean(document.querySelector('.space-sample-banner'))`),
        false,
      );
      assert.equal(
        await page.evaluate(`Boolean(document.querySelector('[data-sample-open]'))`),
        false,
      );
      assert.equal(
        await page.evaluate(`window.__marks`),
        1,
        'seeing existing documents must consume the one-time offer',
      );
    });
  },
);

const slowPreferenceEntry = String.raw`
  import React from 'react';
  import { createRoot } from 'react-dom/client';
  import { SpaceApp } from './packages/review-ui/src/SpaceApp.tsx';

  window.__sampleMarks = 0;
  const documents = [];
  const nodes = [];
  let treeRevision = 0;
  const api = async (method, args) => {
    if (method === 'getTreeSnapshot') {
      return {
        documents: documents.map((item) => ({ id: item.id, title: item.title, revision: item.revision })),
        nodes: structuredClone(nodes),
        treeRevision,
      };
    }
    if (method === 'listDocuments' || method === 'getDocumentSummaries')
      return documents.map((item) => ({ id: item.id, title: item.title, revision: item.revision }));
    if (method === 'createDocument') {
      const document = {
        id: 'created-while-pending', title: 'My first document',
        content: '# My first document\n\nDraft', version: 0, revision: 1,
        suggestions: [], comments: [],
      };
      documents.push(document);
      nodes.push({
        id: 'document:' + document.id, kind: 'document', documentId: document.id,
        parentId: null, sortOrder: 0,
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      });
      treeRevision += 1;
      return { id: document.id, title: document.title, version: 0, content: document.content };
    }
    if (method === 'readDocument') return structuredClone(documents[0] ?? null);
    if (method === 'listSuggestions' || method === 'listComments') return [];
    if (method === 'readCollaboration') return { global: null, document: null };
    return {};
  };
  const adapter = {
    capabilities: { available: [] },
    reviewApi: { version: 1, request: api },
    sampleOnboarding: {
      sampleOffered: () => new Promise((resolve) => setTimeout(() => resolve(false), 250)),
      markSampleOffered: () => { window.__sampleMarks += 1; },
    },
    navigation: { getDocumentId: () => null, setDocumentId: () => {} },
  };
  createRoot(document.getElementById('root')).render(
    <SpaceApp adapter={adapter} language="zh" t={(key) => key} />
  );
`;

test(
  'a slow first-run preference read cannot cover a document created meanwhile',
  {
    skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN',
    timeout: 30000,
  },
  async () => {
    await withBrowserPage(slowPreferenceEntry, async (page) => {
      await until(
        () => page.evaluate(`Boolean(document.querySelector('.space-home-new'))`),
        'the empty workspace did not render',
      );
      await page.evaluate(`document.querySelector('.space-home-new').click()`);
      await until(
        () =>
          page.evaluate(
            `!Boolean(document.querySelector('.space-home-empty')) &&
             Boolean(document.querySelector('.space-sample-banner')) === false`,
          ),
        'the new document did not open',
      );
      await new Promise((resolve) => setTimeout(resolve, 400));
      assert.equal(
        await page.evaluate(`Boolean(document.querySelector('.space-sample-banner'))`),
        false,
        'the sample must not replace a document that appeared while preferences loaded',
      );
      assert.equal(await page.evaluate(`window.__sampleMarks`), 1);
    });
  },
);
