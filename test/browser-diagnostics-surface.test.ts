import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { sanitizeEvent } from '../packages/diagnostics/src/index.ts';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';

const diagnosticsEntry = String.raw`
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {SpaceApp} from './packages/review-ui/src/SpaceApp.tsx';
  import {browserDiagnostic, newRequestId} from './packages/diagnostics/src/browser.ts';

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
  window.__copied = '';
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
    diagnostics: {host: 'browser-extension', version: 'test'},
    clipboard: {writeText: async (text) => { window.__copied = text; }},
    navigation: {getDocumentId: () => null, setDocumentId: () => {}},
  };
  browserDiagnostic('request.failure', {
    level: 'error',
    operation: 'decide',
    outcome: 'failure',
    errorCode: 'INTERNAL_ERROR',
    faultDomain: 'core',
    requestId: newRequestId(),
    phase: 'decide-write',
    message: 'SECRET_PROMPT',
    token: 'SECRET_CREDENTIAL',
    error: 'SECRET_RAW_ERROR',
    body: 'SENSITIVE_INPUT_TEXT',
  });
  createRoot(document.getElementById('root')).render(<SpaceApp adapter={adapter} t={(key) => key} />);
`;

test(
  'a mounted workbench opens and exports diagnostics while the service is blocked',
  {
    skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN',
    timeout: 30000,
  },
  async () => {
    await withBrowserPage(diagnosticsEntry, async (page) => {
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

      const opened = await page.evaluate(`(() => {
        const button = document.querySelector('button[aria-label="diagnostics.title"]');
        if (!button) return false;
        button.focus();
        button.click();
        return true;
      })()`);
      assert.equal(opened, true, 'the user entry must open diagnostics while blocked');
      await until(
        async () =>
          Boolean(await page.evaluate(`Boolean(document.querySelector('.space-dialog textarea'))`)),
        'the diagnostics dialog did not open while blocked',
      );
      await until(
        async () =>
          Boolean(
            await page.evaluate(
              `Boolean(document.activeElement && document.activeElement.closest('.space-dialog'))`,
            ),
          ),
        'focus did not move into the diagnostics dialog',
      );

      const summary = String(
        await page.evaluate(`document.querySelector('.space-dialog textarea')?.value || ''`),
      );
      assert.match(summary, /"errorCode": "INTERNAL_ERROR"/);
      assert.doesNotMatch(
        summary,
        /SECRET_PROMPT|SECRET_CREDENTIAL|SECRET_RAW_ERROR|SECRET_RAW_EXCEPTION|SENSITIVE_INPUT_TEXT/,
      );

      await page.evaluate(
        `document.querySelector('.space-dialog .space-dialog-actions .is-primary')?.click()`,
      );
      await until(
        async () => Boolean(await page.evaluate(`Boolean(window.__copied)`)),
        'copying diagnostics did not reach the clipboard',
      );
      const copied = String(await page.evaluate('window.__copied'));
      assert.match(copied, /"errorCode": "INTERNAL_ERROR"/);
      assert.doesNotMatch(
        copied,
        /SECRET_PROMPT|SECRET_CREDENTIAL|SECRET_RAW_ERROR|SECRET_RAW_EXCEPTION|SENSITIVE_INPUT_TEXT/,
      );

      await page.evaluate(
        `document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true}))`,
      );
      await until(
        async () => !(await page.evaluate(`Boolean(document.querySelector('.space-dialog'))`)),
        'the diagnostics dialog did not close',
      );
      assert.equal(
        await page.evaluate(`document.activeElement?.getAttribute('aria-label') || ''`),
        'diagnostics.title',
        'closing diagnostics must restore focus to its user entry',
      );
    });
  },
);

test('extension request failures enter the safe page diagnostics buffer', async () => {
  const entry = await readFile(
    new URL('../apps/browser-extension/review-entry.tsx', import.meta.url),
    'utf8',
  );
  const background = await readFile(
    new URL('../apps/browser-extension/background.ts', import.meta.url),
    'utf8',
  );
  assert.match(entry, /browserDiagnostic\('request\.failure'/);
  assert.match(entry, /operation: safeOperation\(method\)/);
  assert.match(entry, /errorCode,\s*faultDomain,\s*requestId,\s*phase/);
  assert.match(entry, /console\.error\('\[CoSpace diagnostics\] request\.failure'/);
  assert.match(background, /typeof error\.phase === 'string'/);
  assert.match(
    background,
    /function responseErrorCode\(error: unknown\)[\s\S]*safeErrorCode\(error\)[\s\S]*'EXTENSION_OPERATION_FAILED'/,
  );
  const event = sanitizeEvent({
    schemaVersion: 1,
    timestamp: '2026-12-06T00:00:00.000Z',
    level: 'error',
    event: 'request.failure',
    component: 'browser',
    host: 'browser-extension',
    runtimeId: 'ea2d143c-9c03-4513-8266-3690e7ab09d6',
    operation: 'decide',
    outcome: 'failure',
    errorCode: 'INTERNAL_ERROR',
    faultDomain: 'core',
    phase: 'decide-write',
  });
  assert.ok(event);
  assert.equal(event.phase, 'decide-write');
  assert.equal(event.host, 'browser-extension');
  assert.equal(event.faultDomain, 'core');
});
