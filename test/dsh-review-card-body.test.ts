import test from 'node:test';
import assert from 'node:assert/strict';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';

async function clickByText(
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

const cardEntry = `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {createReviewCardBody} from './adapters/dsh/client/review-card.tsx';
  window.__doc = {
    id: 'doc-1', title: 'Review card', version: 1, revision: 1,
    suggestions: ['s1', 's2', 's3', 's4', 's5'].map((id, index) => ({
      id, status: 'pending', baseVersion: 1, from: index * 10, to: index * 10 + 4,
      expected: index === 3 ? 'old '.repeat(40) : 'old ' + id,
      replacement: index === 3 ? 'new '.repeat(40) : 'new ' + id,
      explanation: 'why ' + id,
      order: index,
    })),
  };
  window.__failRead = false;
  window.__failSidebar = false;
  window.__acts = [];
  window.__approvals = [];
  window.__sidebarCalls = [];
  window.__pageCalls = [];
  window.__changeListeners = [];
  const request = async (method, args) => {
    if (method === 'readDocument') {
      if (window.__failRead) throw Object.assign(new Error('offline'), {code: 'REQUEST_FAILED'});
      return structuredClone(window.__doc);
    }
    if (method === 'decideBatch') {
      window.__approvals.push(structuredClone(args));
      if (args.revision !== window.__doc.revision)
        throw Object.assign(new Error('changed'), {code: 'VERSION_CONFLICT'});
      const pending = new Set(window.__doc.suggestions.filter((item) => item.status === 'pending').map((item) => String(item.id)));
      if (!args.suggestionIds.every((id) => pending.has(id)))
        throw Object.assign(new Error('changed'), {code: 'DECISION_CONFLICT'});
      const accepted = new Set(args.suggestionIds.map(String));
      window.__doc = {
        ...window.__doc,
        version: window.__doc.version + 1,
        revision: window.__doc.revision + 1,
        suggestions: window.__doc.suggestions.filter((item) => !accepted.has(String(item.id))),
      };
      return {
        id: 'doc-1',
        version: window.__doc.version,
        revision: window.__doc.revision,
        results: args.suggestionIds.map((id) => ({id, status: 'accepted', version: window.__doc.version})),
        document: structuredClone(window.__doc),
      };
    }
    return {};
  };
  const adapter = {
    reviewApi: {
      request,
      subscribeChanges(listener) {
        window.__changeListeners.push(listener);
        return () => {
          window.__changeListeners = window.__changeListeners.filter((item) => item !== listener);
        };
      },
    },
    navigation: {
      openDocument: async (id) => {
        window.__sidebarCalls.push(id);
        if (window.__failSidebar) throw new Error('sidebar unavailable');
      },
      openDocumentInPage: (id) => { window.__pageCalls.push(id); },
    },
  };
  const t = (key, vars) => vars ? key + ':' + JSON.stringify(vars) : key;
  const Body = createReviewCardBody({adapter, t});
  createRoot(document.getElementById('root')).render(
    <Body
      proposal={{cardId: 'card-1', details: {docId: 'doc-1', suggestionIds: ['s1', 's2', 's3', 's4', 's5']}}}
      act={async (action) => {
        window.__acts.push(action);
        return {status: 'settled', decision: {phase: 'accepted'}};
      }}
    />,
  );
`;

test(
  'the review card shows every change in full, recounts after another window, and recovers a failed sidebar open',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 60000 },
  async () => {
    await withBrowserPage(cardEntry, async (page) => {
      await until(
        async () =>
          Number(
            await page.evaluate(`document.querySelectorAll('.space-card-change-details').length`),
          ) === 5,
        'the card did not render all five changes',
      );
      assert.equal(
        await page.evaluate(`document.querySelector('.space-card-large-primary')?.disabled`),
        false,
      );
      const bodyText = String(await page.evaluate('document.body.textContent'));
      assert.ok(
        bodyText.includes('old '.repeat(40)),
        'the long expected text must be available in full',
      );
      assert.ok(
        bodyText.includes('new '.repeat(40)),
        'the long replacement text must be available in full',
      );
      assert.match(
        String(
          await page.evaluate(`document.querySelector('.space-card-large-primary')?.textContent`),
        ),
        /card\.acceptCount:.*5/,
      );

      // Another window handled two suggestions while this card was open; the
      // shared change feed recounts the card without a click.
      await until(
        async () => Number(await page.evaluate('window.__changeListeners.length')) === 1,
        'the card did not subscribe to document changes',
      );
      await page.evaluate(
        `window.__doc = {...window.__doc, version: 2, revision: 2, suggestions: window.__doc.suggestions.filter((item) => ['s3','s4','s5'].includes(item.id))}`,
      );
      await page.evaluate(`window.__changeListeners[0]({type: 'changed', documentId: 'doc-1'})`);
      await until(
        async () =>
          Number(
            await page.evaluate(`document.querySelectorAll('.space-card-change-details').length`),
          ) === 3,
        'the card did not recount the remaining three changes',
      );
      assert.match(
        String(
          await page.evaluate(`document.querySelector('.space-card-large-primary')?.textContent`),
        ),
        /card\.acceptCount:.*3/,
      );

      // A change between confirmation and submission must make the transaction
      // fail atomically, keep the new state, and require a fresh confirmation.
      await page.evaluate(
        `window.__doc = {...window.__doc, version: 3, revision: 3, suggestions: window.__doc.suggestions.filter((item) => ['s3','s4'].includes(item.id))}`,
      );
      await page.evaluate(`document.querySelector('.space-card-large-primary').click()`);
      await until(
        async () =>
          String(
            await page.evaluate(`document.querySelector('.space-card-large')?.textContent || ''`),
          ).includes('card.changed'),
        'the card did not ask for reconfirmation after the document changed',
      );
      assert.equal(await page.evaluate('window.__approvals.length'), 1);
      const rejected = JSON.parse(
        String(await page.evaluate('JSON.stringify(window.__approvals[0])')),
      );
      assert.equal(rejected.revision, 2);
      assert.deepEqual(rejected.suggestionIds, ['s3', 's4', 's5']);
      assert.equal(await page.evaluate('window.__doc.content'), undefined);
      assert.equal(await page.evaluate('window.__doc.version'), 3);
      await until(
        async () =>
          Number(
            await page.evaluate(`document.querySelectorAll('.space-card-change-details').length`),
          ) === 2,
        'the card did not recount the remaining two changes',
      );
      await page.evaluate(`document.querySelector('.space-card-large-primary').click()`);
      await until(
        async () => Number(await page.evaluate('window.__approvals.length')) === 2,
        'the confirmed accept was not sent',
      );
      const approved = JSON.parse(
        String(await page.evaluate('JSON.stringify(window.__approvals[1])')),
      );
      assert.equal(approved.revision, 3);
      assert.deepEqual(approved.suggestionIds, ['s3', 's4']);
      assert.equal(await page.evaluate('window.__acts.length'), 0);
      await until(
        async () =>
          Number(
            await page.evaluate(`document.querySelectorAll('.space-card-change-details').length`),
          ) === 0,
        'the accepted suggestions stayed actionable',
      );

      // A failed sidebar open stays visible and offers retry and full-page entry.
      await page.evaluate('window.__failSidebar = true');
      await clickByText(page, '.space-card-large-foot button', 'card.view');
      await until(
        async () =>
          String(
            await page.evaluate(`document.querySelector('.space-card-large')?.textContent || ''`),
          ).includes('card.openFailed'),
        'a failed sidebar open had no visible feedback',
      );
      await clickByText(page, '.space-card-large-foot button', 'card.retry');
      await until(
        async () => Number(await page.evaluate('window.__sidebarCalls.length')) >= 2,
        'retry did not try the sidebar again',
      );
      await clickByText(page, '.space-card-large-foot button', 'card.openInPage');
      await until(
        async () => Number(await page.evaluate('window.__pageCalls.length')) === 1,
        'the full-page fallback was not used',
      );
      await page.evaluate('window.__failSidebar = true');
      await clickByText(page, '.space-card-large-foot button', 'card.view');
      await until(
        async () =>
          String(
            await page.evaluate(`document.querySelector('.space-card-large')?.textContent || ''`),
          ).includes('card.openFailed'),
        'a second failed sidebar open had no feedback',
      );
      await page.evaluate('window.__failSidebar = false');
      await clickByText(page, '.space-card-large-foot button', 'card.retry');
      await until(
        async () =>
          !String(
            await page.evaluate(`document.querySelector('.space-card-large')?.textContent || ''`),
          ).includes('card.openFailed'),
        'the navigation error did not clear after a successful retry',
      );
    });
  },
);

const unavailableEntry = `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {createReviewCardBody} from './adapters/dsh/client/review-card.tsx';
  window.__doc = {
    id: 'doc-1', title: 'Review card', version: 1, revision: 1,
    suggestions: [{id: 's1', status: 'pending', baseVersion: 1, from: 0, to: 3, expected: 'old', replacement: 'new', order: 1}],
  };
  window.__failRead = true;
  window.__acts = 0;
  const adapter = {
    reviewApi: {request: async (method) => {
      if (method === 'readDocument') {
        if (window.__failRead) throw Object.assign(new Error('offline'), {code: 'REQUEST_FAILED'});
        return structuredClone(window.__doc);
      }
      return {};
    }},
    navigation: {},
  };
  const t = (key, vars) => vars ? key + ':' + JSON.stringify(vars) : key;
  const Body = createReviewCardBody({adapter, t});
  createRoot(document.getElementById('root')).render(
    <Body
      proposal={{details: {docId: 'doc-1', suggestionIds: ['s1']}}}
      act={async () => { window.__acts += 1; return {status: 'settled', decision: {phase: 'accepted'}}; }}
    />,
  );
`;

test(
  'a review card cannot accept while loading or after a failed read, and reload recovers it',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 60000 },
  async () => {
    await withBrowserPage(unavailableEntry, async (page) => {
      await until(
        async () =>
          String(
            await page.evaluate(`document.querySelector('.space-card-large')?.textContent || ''`),
          ).includes('card.unavailable'),
        'the failed read did not make the document unavailable',
      );
      assert.equal(
        await page.evaluate(`document.querySelector('.space-card-large-primary')?.disabled`),
        true,
      );
      await page.evaluate('window.__failRead = false');
      await clickByText(page, '.space-card-large-foot button', 'card.reload');
      await until(
        async () =>
          Number(
            await page.evaluate(`document.querySelectorAll('.space-card-change-details').length`),
          ) === 1,
        'reload did not recover the card',
      );
      assert.equal(
        await page.evaluate(`document.querySelector('.space-card-large-primary')?.disabled`),
        false,
      );
    });
  },
);
