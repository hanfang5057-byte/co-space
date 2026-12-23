import test from 'node:test';
import assert from 'node:assert/strict';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';

async function click(page: { evaluate(expression: string): Promise<unknown> }, selector: string) {
  const clicked = await page.evaluate(`(() => {
    const target = document.querySelector(${JSON.stringify(selector)});
    if (!target) return false;
    target.click();
    return true;
  })()`);
  assert.equal(clicked, true, `missing clickable control: ${selector}`);
}

const renameEntry = `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {SpaceApp} from './packages/review-ui/src/SpaceApp.tsx';
  const doc = {
    id: 'doc-1', title: 'Old title',
    content: '# Old title\\n\\nBody stays\\n\\n\`\`\`md\\n# Example heading\\n\`\`\`\\n',
    version: 2, revision: 2, suggestions: [], comments: [], editable: true,
    createdAt: null, updatedAt: null,
  };
  window.__doc = doc;
  const summary = {id: 'doc-1', title: 'Old title', version: 2, revision: 2, pending: 0, createdAt: null, updatedAt: null};
  const tree = {
    treeRevision: 1,
    documents: [summary],
    nodes: [{id: 'node-1', kind: 'document', documentId: 'doc-1', parentId: null, sortOrder: 0, createdAt: null, updatedAt: null}],
  };
  window.__updates = [];
  const request = async (method, args) => {
    if (method === 'getTreeSnapshot') return structuredClone(tree);
    if (method === 'listDocuments') return [summary];
    if (method === 'readDocument') return structuredClone(window.__doc);
    if (method === 'updateDocument') {
      if (args.baseVersion !== window.__doc.version)
        throw Object.assign(new Error('Document changed'), {code: 'VERSION_CONFLICT'});
      window.__updates.push(structuredClone(args));
      window.__doc.content = args.content;
      window.__doc.version = args.baseVersion + 1;
      window.__doc.revision = window.__doc.version;
      return {id: 'doc-1', version: window.__doc.version, content: window.__doc.content};
    }
    if (method === 'getUser') return null;
    return {};
  };
  const adapter = {
    capabilities: {available: []},
    reviewApi: {request},
    conversation: {},
    clipboard: {writeText: async (text) => { window.__copied = text; }},
    navigation: {getDocumentId: () => null, setDocumentId: () => {}, subscribeDocumentId: () => () => {}},
    identity: {getCurrentUser: async () => null},
  };
  createRoot(document.getElementById('root')).render(
    <SpaceApp adapter={adapter} t={(key, vars) => vars ? key + ':' + JSON.stringify(vars) : key} />,
  );
`;

async function setInput(page: { evaluate(expression: string): Promise<unknown> }, value: string) {
  await page.evaluate(`(() => {
    const input = document.querySelector('.space-tree-dialog input');
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set;
    setter.call(input, ${JSON.stringify(value)});
    input.dispatchEvent(new Event('input', {bubbles: true}));
    return true;
  })()`);
}

test(
  'rename previews and writes only the leading title, validates length, and blocks annotated documents before input',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 60000 },
  async () => {
    await withBrowserPage(renameEntry, async (page) => {
      await until(
        async () =>
          Boolean(
            await page.evaluate(
              `Boolean(document.querySelector('[aria-label="tree.renameDocument"]'))`,
            ),
          ),
        'the tree rename control did not render',
      );
      await click(page, '[aria-label="tree.renameDocument"]');
      await until(
        async () =>
          Boolean(
            await page.evaluate(`Boolean(document.querySelector('.space-tree-dialog input'))`),
          ),
        'the rename dialog did not open',
      );
      const preview = String(
        await page.evaluate(`document.querySelector('.space-tree-dialog').textContent`),
      );
      assert.match(preview, /home\.renameWillReplace/);
      assert.match(preview, /home\.renameBodyUnchanged/);

      const tooLong = '😀'.repeat(101);
      await setInput(page, tooLong);
      await until(
        async () =>
          Boolean(
            await page.evaluate(`Boolean(document.querySelector('.space-tree-dialog-error'))`),
          ),
        'the overlong title was not blocked visibly',
      );
      assert.equal(
        await page.evaluate(
          `Boolean(document.querySelector('.space-tree-dialog .is-primary')?.disabled)`,
        ),
        true,
      );
      await setInput(page, 'New title');
      await click(page, '.space-tree-dialog .space-dialog-actions .is-primary');
      await until(
        async () => Number(await page.evaluate('window.__updates.length')) === 1,
        'rename was not saved',
      );
      const updated = JSON.parse(
        String(await page.evaluate('JSON.stringify(window.__updates[0])')),
      ) as {
        content: string;
      };
      assert.equal(updated.content, '# New title\n\nBody stays\n\n```md\n# Example heading\n```\n');

      // Cancel writes nothing.
      await click(page, '[aria-label="tree.renameDocument"]');
      await until(
        async () =>
          Boolean(
            await page.evaluate(`Boolean(document.querySelector('.space-tree-dialog input'))`),
          ),
        'the rename dialog did not reopen',
      );
      await setInput(page, 'Cancelled title');
      await page.evaluate(`(() => {
        const buttons = [...document.querySelectorAll('.space-tree-dialog .space-dialog-actions button')];
        buttons.find((button) => button.textContent === 'home.cancel')?.click();
      })()`);
      await until(
        async () => !(await page.evaluate(`Boolean(document.querySelector('.space-tree-dialog'))`)),
        'the rename dialog did not close on cancel',
      );
      assert.equal(await page.evaluate('window.__updates.length'), 1);

      // Another window changes the H1 to a titleless document while this dialog
      // is open. Saving the stale preview must not silently insert into the new
      // version; the dialog refreshes and asks for confirmation again.
      await click(page, '[aria-label="tree.renameDocument"]');
      await until(
        async () =>
          Boolean(
            await page.evaluate(`Boolean(document.querySelector('.space-tree-dialog input'))`),
          ),
        'the rename dialog did not reopen for the cross-window case',
      );
      await setInput(page, 'Cross title');
      await page.evaluate(
        `window.__doc = {...window.__doc, content: 'Body without title', version: window.__doc.version + 1, revision: window.__doc.version + 1}`,
      );
      await click(page, '.space-tree-dialog .space-dialog-actions .is-primary');
      await until(
        async () =>
          String(
            await page.evaluate(`document.querySelector('.space-tree-dialog')?.textContent || ''`),
          ).includes('home.renameRefreshed'),
        'the stale rename preview was not refreshed after the version conflict',
      );
      assert.equal(await page.evaluate('window.__updates.length'), 1);
      const refreshed = String(
        await page.evaluate(`document.querySelector('.space-tree-dialog')?.textContent || ''`),
      );
      assert.match(refreshed, /home\.renameWillInsert/);
      await click(page, '.space-tree-dialog .space-dialog-actions .is-primary');
      await until(
        async () => Number(await page.evaluate('window.__updates.length')) === 2,
        'the refreshed rename preview was not saved',
      );
      const crossUpdated = JSON.parse(
        String(await page.evaluate('JSON.stringify(window.__updates[1])')),
      ) as { content: string; baseVersion: number };
      assert.equal(crossUpdated.content, '# Cross title\n\nBody without title');
      assert.equal(crossUpdated.baseVersion, 4);

      // An annotated document explains the lock before showing any input.
      await page.evaluate(
        `window.__doc = {...window.__doc, editable: false, suggestions: [{id: 's1', status: 'pending', baseVersion: 3, from: 0, to: 5, expected: 'Body', replacement: 'New', order: 1}]}`,
      );
      await click(page, '[aria-label="tree.renameDocument"]');
      await until(
        async () =>
          String(
            await page.evaluate(`document.querySelector('.space-tree-dialog')?.textContent || ''`),
          ).includes('tree.renameBlockedTitle'),
        'the rename restriction was not explained',
      );
      assert.equal(
        await page.evaluate(`Boolean(document.querySelector('.space-tree-dialog input'))`),
        false,
        'a blocked rename must not show a name input first',
      );
      const blocked = String(
        await page.evaluate(`document.querySelector('.space-tree-dialog').textContent`),
      );
      assert.match(blocked, /edit\.blocker\.pendingSuggestions/);
      assert.match(blocked, /tree\.renameBlockedOpen/);
    });
  },
);

const conflictEntry = `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {SpaceApp} from './packages/review-ui/src/SpaceApp.tsx';
  window.__doc = {
    id: 'doc-1', title: 'Conflict', content: 'hello world', version: 3, revision: 3,
    editable: false,
    suggestions: [{id: 's1', status: 'conflicted', baseVersion: 1, from: 0, to: 5, expected: 'hello', replacement: 'hi', order: 1}],
    comments: [{
      id: 'c1', docId: 'doc-1', quote: 'world', body: 'please revise', status: 'pending',
      anchor: {from: 6, to: 11, version: 3}, contextBefore: 'hello ', contextAfter: '',
      processing: {status: 'pending', suggestionIds: [], reason: null, operationId: null, updatedAt: null},
      createdAt: '2026-01-01T00:00:00.000Z',
    }],
    createdAt: null, updatedAt: null,
  };
  window.__decides = [];
  window.__deletes = [];
  const visible = () => ({
    ...structuredClone(window.__doc),
    suggestions: structuredClone(window.__doc.suggestions.filter((item) => item.status === 'pending' || item.status === 'conflicted')),
  });
  const summary = () => ({id: 'doc-1', title: 'Conflict', version: window.__doc.version, revision: window.__doc.revision, pending: window.__doc.suggestions.filter((item) => item.status === 'pending' || item.status === 'conflicted').length, createdAt: null, updatedAt: null});
  const request = async (method, args) => {
    if (method === 'getTreeSnapshot') return {treeRevision: 1, documents: [summary()], nodes: [{id: 'node-1', kind: 'document', documentId: 'doc-1', parentId: null, sortOrder: 0, createdAt: null, updatedAt: null}]};
    if (method === 'listDocuments') return [summary()];
    if (method === 'readDocument') return visible();
    if (method === 'decide') {
      window.__decides.push(structuredClone(args));
      const suggestion = window.__doc.suggestions.find((item) => String(item.id) === String(args.suggestionId));
      if (suggestion && args.decision === 'reject') suggestion.status = 'rejected';
      return {id: args.suggestionId, status: args.decision === 'reject' ? 'rejected' : 'accepted', version: window.__doc.version, document: visible()};
    }
    if (method === 'deleteComment') {
      window.__deletes.push(structuredClone(args));
      window.__doc.comments = window.__doc.comments.filter((item) => item.id !== args.commentId);
      return {docId: 'doc-1', deleted: true};
    }
    if (method === 'getUser') return null;
    return {};
  };
  const adapter = {
    capabilities: {available: []},
    reviewApi: {request},
    conversation: {},
    clipboard: {writeText: async () => {}},
    navigation: {getDocumentId: () => 'doc-1', setDocumentId: () => {}, subscribeDocumentId: () => () => {}},
    identity: {getCurrentUser: async () => null},
  };
  createRoot(document.getElementById('root')).render(
    <SpaceApp adapter={adapter} t={(key, vars) => vars ? key + ':' + JSON.stringify(vars) : key} />,
  );
`;

test(
  'a conflicted suggestion can be discarded, remaining blockers stay specific, and the last one unlocks editing',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 60000 },
  async () => {
    await withBrowserPage(conflictEntry, async (page) => {
      await until(
        async () =>
          Boolean(
            await page.evaluate(`Boolean(document.querySelector('.space-suggestion-discard'))`),
          ),
        'the conflicted suggestion did not render its discard action',
      );
      await click(page, '.space-suggestion-discard');
      await until(
        async () =>
          Boolean(
            await page.evaluate(
              `Boolean(document.querySelector('.space-suggestion-discard-confirm .is-danger'))`,
            ),
          ),
        'discarding a conflict did not ask for confirmation',
      );
      await click(page, '.space-suggestion-discard-confirm .is-danger');
      await until(
        async () => Number(await page.evaluate('window.__decides.length')) === 1,
        'the conflict was not closed',
      );
      const decision = JSON.parse(
        String(await page.evaluate('JSON.stringify(window.__decides[0])')),
      );
      assert.equal(decision.decision, 'reject');
      assert.equal(await page.evaluate('window.__doc.content'), 'hello world');
      assert.equal(await page.evaluate('window.__doc.version'), 3);
      assert.equal(await page.evaluate(`window.__doc.suggestions[0].status`), 'rejected');
      await until(
        async () =>
          !(await page.evaluate(`Boolean(document.querySelector('.space-suggestion-discard'))`)),
        'the closed conflict stayed in the pending list',
      );

      // The blocker dialog names only the remaining unsent comment.
      await click(page, '.space-mode-switch');
      await until(
        async () =>
          Boolean(
            await page.evaluate(`Boolean(document.querySelector('.space-edit-blocker-dialog'))`),
          ),
        'the edit blocker dialog did not open',
      );
      const blockers = String(
        await page.evaluate(`document.querySelector('.space-edit-blocker-dialog').textContent`),
      );
      assert.match(blockers, /edit\.blocker\.pendingComments/);
      assert.doesNotMatch(blockers, /edit\.blocker\.conflictedSuggestions/);
      await page.evaluate(`(() => {
        const buttons = [...document.querySelectorAll('.space-edit-blocker-dialog .space-dialog-actions button')];
        buttons.at(-1)?.click();
      })()`);
      await until(
        async () =>
          !(await page.evaluate(`Boolean(document.querySelector('.space-edit-blocker-dialog'))`)),
        'the blocker dialog did not close',
      );

      // Deleting the user's unsent comment removes the last blocker.
      await click(page, '.space-comment-delete-icon');
      await until(
        async () =>
          Boolean(
            await page.evaluate(
              `Boolean(document.querySelector('.space-comment-footer .is-danger'))`,
            ),
          ),
        'comment deletion did not ask for confirmation',
      );
      await click(page, '.space-comment-footer .is-danger');
      await until(
        async () => Number(await page.evaluate('window.__deletes.length')) === 1,
        'the comment was not deleted',
      );
      await until(
        async () =>
          !(await page.evaluate(`Boolean(document.querySelector('.space-comment-balloon'))`)),
        'the deleted comment stayed visible',
      );
      await until(
        async () =>
          (await page.evaluate(
            `document.querySelector('.space-mode-switch')?.getAttribute('aria-disabled')`,
          )) === null,
        'editing did not unlock after the last review item was resolved',
      );
    });
  },
);

const draftEntry = `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {SpaceDocumentView} from './packages/review-ui/src/SpaceDocumentView.tsx';
  import {useSpaceReview} from './packages/review-ui/src/use-space-review.ts';
  window.__doc = {
    id: 'doc-1', title: 'Draft', content: 'base content', version: 1, revision: 1,
    suggestions: [], comments: [], editable: true, createdAt: null, updatedAt: null,
  };
  window.__failReads = false;
  window.__failUpdates = false;
  window.__updates = [];
  window.__copied = null;
  const request = async (method, args) => {
    if (method === 'readDocument') {
      if (window.__failReads) throw Object.assign(new Error('offline'), {code: 'REQUEST_FAILED'});
      return structuredClone(window.__doc);
    }
    if (method === 'updateDocument') {
      if (window.__failUpdates) throw Object.assign(new Error('offline'), {code: 'REQUEST_FAILED'});
      window.__updates.push(structuredClone(args));
      window.__doc.content = args.content;
      window.__doc.version = args.baseVersion + 1;
      window.__doc.revision = window.__doc.version;
      return {id: 'doc-1', version: window.__doc.version, content: window.__doc.content};
    }
    if (method === 'getUser') return null;
    return {};
  };
  const adapter = {
    capabilities: {available: ['clipboard.write']},
    reviewApi: {request},
    conversation: {},
    clipboard: {writeText: async (text) => { window.__copied = text; }},
    navigation: {getDocumentId: () => 'doc-1', setDocumentId: () => {}, subscribeDocumentId: () => () => {}},
    identity: {getCurrentUser: async () => null},
  };
  function App() {
    const review = useSpaceReview(request, 'doc-1', null, (key, vars) => vars ? key + ':' + JSON.stringify(vars) : key, adapter, null);
    window.__review = review;
    return <SpaceDocumentView review={review} docId="doc-1" user={null} adapter={adapter} sessionId={null} t={(key, vars) => vars ? key + ':' + JSON.stringify(vars) : key} />;
  }
  createRoot(document.getElementById('root')).render(<App/>);
`;

test(
  'a protected draft can compare the new version again, keep or discard explicitly, and retry or copy a failed save in place',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 60000 },
  async () => {
    await withBrowserPage(draftEntry, async (page) => {
      await until(
        async () => Boolean(await page.evaluate('Boolean(window.__review && window.__review.doc)')),
        'the document did not load',
      );
      await page.evaluate(`window.__review.startEditing()`);
      await until(
        async () => (await page.evaluate('window.__review.editing')) === true,
        'editing did not start',
      );
      await page.evaluate(`window.__review.markEditDirty('local draft')`);
      await until(
        async () =>
          Boolean(await page.evaluate("!!document.querySelector('.space-save-trigger:enabled')")),
        'draft details available',
      );
      assert.equal(await page.evaluate("!!document.querySelector('.space-draft-safety')"), false);
      await page.evaluate("document.querySelector('.space-save-trigger').click();true");
      await until(
        async () =>
          String(
            await page.evaluate(`document.querySelector('.space-draft-safety')?.textContent || ''`),
          ).includes('edit.draftLocalNote'),
        'the draft location was not shown',
      );

      // A remote save arrives while the draft is dirty; only the draft stays local.
      await page.evaluate(
        `window.__doc = {...window.__doc, version: 2, revision: 2, content: 'remote content'}; window.__review.reload('doc-1')`,
      );
      await until(
        async () =>
          String(
            await page.evaluate(
              `document.querySelector('.space-remote-change')?.textContent || ''`,
            ),
          ).includes('edit.remoteChanged'),
        'the remote version did not surface',
      );
      await page.evaluate(`(() => {
        const button = [...document.querySelectorAll('.space-remote-change button')].find((item) => item.textContent === 'edit.compare');
        button?.click();
      })()`);
      await until(
        async () =>
          Boolean(await page.evaluate(`Boolean(document.querySelector('.space-compare-dialog'))`)),
        'the comparison dialog did not open',
      );
      const comparison = String(
        await page.evaluate(`document.querySelector('.space-compare-dialog').textContent`),
      );
      assert.match(comparison, /local draft/);
      assert.match(comparison, /remote content/);
      await page.evaluate(`(() => {
        const button = [...document.querySelectorAll('.space-compare-dialog .space-dialog-actions button')].find((item) => item.textContent === 'edit.keepEditing');
        button?.click();
      })()`);
      await until(
        async () =>
          !(await page.evaluate(`Boolean(document.querySelector('.space-compare-dialog'))`)),
        'the comparison dialog did not close',
      );
      assert.equal(await page.evaluate('window.__review.editInitialContent'), 'local draft');

      // Keep draft still leaves the version choice and comparison available.
      await page.evaluate(`(() => {
        const button = [...document.querySelectorAll('.space-remote-change button')].find((item) => item.textContent === 'edit.keepDraft');
        button?.click();
      })()`);
      await until(
        async () =>
          String(
            await page.evaluate(
              `document.querySelector('.space-remote-change')?.textContent || ''`,
            ),
          ).includes('edit.remoteKept'),
        'keeping the draft did not keep the version controls',
      );
      await page.evaluate(`(() => {
        const button = [...document.querySelectorAll('.space-remote-change button')].find((item) => item.textContent === 'edit.compare');
        button?.click();
      })()`);
      await until(
        async () =>
          Boolean(await page.evaluate(`Boolean(document.querySelector('.space-compare-dialog'))`)),
        'the comparison did not reopen after keeping the draft',
      );
      await page.evaluate(`(() => {
        const button = [...document.querySelectorAll('.space-compare-dialog .space-dialog-actions button')].find((item) => item.textContent === 'edit.keepEditing');
        button?.click();
      })()`);

      // Load latest needs explicit confirmation; cancelling and a failed load keep the draft.
      const openLoadLatest = async () => {
        await page.evaluate(`(() => {
          const button = [...document.querySelectorAll('.space-remote-change button')].find((item) => item.textContent === 'edit.loadLatest');
          button?.click();
        })()`);
        await until(
          async () =>
            Boolean(
              await page.evaluate(`Boolean(document.querySelector('.space-discard-draft-dialog'))`),
            ),
          'the discard confirmation did not open',
        );
      };
      await openLoadLatest();
      await page.evaluate(`(() => {
        const button = [...document.querySelectorAll('.space-discard-draft-dialog .space-dialog-actions button')].find((item) => item.textContent === 'home.cancel');
        button?.click();
      })()`);
      await until(
        async () =>
          !(await page.evaluate(`Boolean(document.querySelector('.space-discard-draft-dialog'))`)),
        'the discard confirmation did not cancel',
      );
      assert.equal(await page.evaluate('window.__review.editInitialContent'), 'local draft');

      await openLoadLatest();
      await page.evaluate('window.__failReads = true');
      await page.evaluate(`(() => {
        const button = [...document.querySelectorAll('.space-discard-draft-dialog .space-dialog-actions button')].find((item) => item.textContent === 'edit.discardConfirmAction');
        button?.click();
      })()`);
      await until(
        async () =>
          String(
            await page.evaluate(
              `document.querySelector('.space-discard-draft-dialog')?.textContent || ''`,
            ),
          ).includes('edit.loadLatestFailed'),
        'a failed load did not report visibly',
      );
      assert.equal(await page.evaluate('window.__review.editInitialContent'), 'local draft');
      await page.evaluate('window.__failReads = false');
      await page.evaluate(`(() => {
        const button = [...document.querySelectorAll('.space-discard-draft-dialog .space-dialog-actions button')].find((item) => item.textContent === 'edit.discardConfirmAction');
        button?.click();
      })()`);
      await until(
        async () =>
          !(await page.evaluate(`Boolean(document.querySelector('.space-discard-draft-dialog'))`)),
        'the confirmed reload did not complete',
      );
      await until(
        async () =>
          (await page.evaluate('window.__review.editInitialContent')) === 'remote content',
        'the confirmed reload did not replace the draft with the latest version',
      );

      // A failed autosave can be copied and retried without leaving edit mode.
      await page.evaluate(`window.__review.startEditing()`);
      await page.evaluate(`window.__review.markEditDirty('second draft')`);
      await page.evaluate('window.__failUpdates = true');
      await until(
        async () => (await page.evaluate('window.__review.editSaveState')) === 'error',
        'the failed autosave did not surface in edit mode',
      );
      await until(
        async () =>
          String(
            await page.evaluate(`document.querySelector('.space-draft-safety')?.textContent || ''`),
          ).includes('edit.autoSaveFailed'),
        'the failed autosave did not explain the draft location',
      );
      await page.evaluate(`(() => {
        const button = [...document.querySelectorAll('.space-draft-safety button')].find((item) => item.textContent === 'edit.copyDraft');
        button?.click();
      })()`);
      await until(
        async () =>
          String((await page.evaluate('window.__copied')) ?? '').trim() === 'second draft',
        'the full draft was not copied',
      );
      const retry = async () => {
        await page.evaluate(
          `[...document.querySelectorAll('.space-draft-safety button')].find(item=>item.textContent==='edit.retrySave').focus();true`,
        );
        await page.pressEnter();
      };
      await retry();
      await until(
        async () =>
          Boolean(
            await page.evaluate(
              "document.activeElement.matches('.space-save-trigger') && !!document.querySelector('.space-draft-safety') && !document.querySelector('.space-dialog-backdrop')",
            ),
          ),
        'failed keyboard retry keeps options reachable',
      );
      await page.evaluate('window.__failUpdates = false');
      await retry();
      await until(
        async () => (await page.evaluate('window.__review.editDirty')) === false,
        'retrying the save did not complete in edit mode',
      );
      await until(
        async () =>
          Boolean(
            await page.evaluate(
              "document.activeElement.matches('.space-save-trigger') && !document.querySelector('.space-save-popover')",
            ),
          ),
        'successful retry returns focus',
      );
    });
  },
);
