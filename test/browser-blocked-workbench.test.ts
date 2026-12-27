import test from 'node:test';
import assert from 'node:assert/strict';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';

const workbenchEntry = String.raw`
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {SpaceApp} from './packages/review-ui/src/SpaceApp.tsx';

  const documents = [{id: 'doc-1', title: 'Example', version: 0, revision: 1}];
  const tree = {
    documents,
    nodes: [{
      id: 'node-1',
      kind: 'document',
      documentId: 'doc-1',
      parentId: null,
      sortOrder: 0,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    }],
    treeRevision: 1,
  };
  window.__fail = false;
  const api = async (method) => {
    if (window.__fail && ['readDocument', 'getTreeSnapshot', 'getDocumentSummaries'].includes(method)) {
      throw Object.assign(new Error('SECRET_RAW_EXCEPTION'), {code: 'INTERNAL_ERROR'});
    }
    if (method === 'getTreeSnapshot') return structuredClone(tree);
    if (method === 'getDocumentSummaries') return structuredClone(documents);
    if (method === 'readDocument') return {
      id: 'doc-1',
      title: 'Example',
      content: 'SENSITIVE_INPUT_TEXT',
      version: 0,
      revision: 1,
      suggestions: [],
      comments: [],
    };
    if (method === 'listSuggestions' || method === 'listComments') return [];
    if (method === 'getUser') return null;
    return {};
  };
  const adapter = {
    capabilities: {available: []},
    reviewApi: {request: api},
    profileBackup: {export: async () => "{}"},
    navigation: {getDocumentId: () => null, setDocumentId: () => {}},
  };
  createRoot(document.getElementById('root')).render(<SpaceApp adapter={adapter} t={(key) => key} />);
`;

test(
  'a mounted workbench keeps backup available while the service is blocked',
  {
    skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN',
    timeout: 30000,
  },
  async () => {
    await withBrowserPage(workbenchEntry, async (page) => {
      await until(
        async () =>
          Boolean(await page.evaluate(`Boolean(document.querySelector('.space-tree-label'))`)),
        'the workbench did not render its document tree',
      );

      await page.evaluate('window.__fail = true');
      const selected = await page.evaluate(`(() => {
        const button = document.querySelector('.space-tree-label');
        if (!button) return false;
        button.focus();
        button.click();
        return true;
      })()`);
      assert.equal(selected, true, 'the document entry must be usable after the service fails');
      await until(
        async () =>
          Boolean(
            await page.evaluate(`Boolean(document.querySelector('.space-service-unavailable'))`),
          ),
        'the injected service failure did not block the workbench',
      );

      await page.evaluate(`document.querySelector('.space-workbench-add')?.click()`);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(
        await page.evaluate(`Boolean(document.querySelector('.space-tree-dialog'))`),
        false,
        'a dialog without allowWhenBlocked must stay hidden while the service is blocked',
      );

      await page.evaluate(`document.querySelector('button[title="tree.backup"]')?.click()`);
      await until(
        async () =>
          Boolean(
            await page.evaluate(`document.querySelector('.space-profile-backup-dialog') !== null`),
          ),
        'the backup dialog did not open while blocked',
      );
      assert.equal(
        await page.evaluate(`document.querySelector('[title="diagnostics.title"]') === null`),
        true,
      );
    });
  },
);
