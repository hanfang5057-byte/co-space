import test from 'node:test';
import assert from 'node:assert/strict';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';

const entry = `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {createReviewCardBody} from './adapters/dsh/client/review-card.tsx';

  const makeSuggestions = (ids) => ids.map((id, index) => ({
    id, status: 'pending', baseVersion: 1, from: index * 10, to: index * 10 + 4,
    expected: 'old ' + id, replacement: 'new ' + id, explanation: 'why ' + id, order: index,
  }));
  window.__doc = {
    id: 'doc-1', title: 'Loading card', version: 1, revision: 1,
    suggestions: makeSuggestions(['s1', 's2', 's3', 's4', 's5']),
  };
  window.__approvals = [];
  window.__changeListeners = [];
  window.__pendingReads = [];
  window.__pendingApprovals = [];
  window.__holdRead = false;
  window.__holdApproval = false;
  const request = async (method) => {
    if (method === 'readDocument') {
      if (window.__holdRead) {
        return new Promise((resolve, reject) => {
          window.__pendingReads.push({resolve, reject});
        });
      }
      return structuredClone(window.__doc);
    }
    return {};
  };
  const approve = async (action, payload) => {
    window.__approvals.push(structuredClone({action, payload}));
    if (window.__holdApproval) {
      return new Promise((resolve) => {
        window.__pendingApprovals.push({resolve, payload: structuredClone(payload)});
      });
    }
    return {status: 'settled', decision: {phase: 'accepted', data: {docId: 'doc-1', accepted: payload.suggestionIds.length, failed: 0}}};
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
    navigation: {},
  };
  const t = (key, vars) => vars ? key + ':' + JSON.stringify(vars) : key;
  const Body = createReviewCardBody({adapter, t});
  createRoot(document.getElementById('root')).render(
    <Body
      proposal={{cardId: 'card-loading', details: {docId: 'doc-1', suggestionIds: ['s1', 's2', 's3', 's4', 's5']}}}
      act={approve}
    />,
  );
`;

test(
  'a card invalidates its verified snapshot during reads and never applies a late approval reply over a newer read',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 60000 },
  async () => {
    await withBrowserPage(entry, async (page) => {
      await until(
        async () =>
          Number(
            await page.evaluate(`document.querySelectorAll('.space-card-change-details').length`),
          ) === 5,
        'the card did not become ready with five changes',
      );
      assert.equal(
        await page.evaluate(`document.querySelector('.space-card-large-primary')?.disabled`),
        false,
      );

      // A relevant change immediately revokes submit eligibility while the read is pending.
      await page.evaluate(
        `window.__doc = {...window.__doc, version: 2, revision: 2, suggestions: window.__doc.suggestions.filter((item) => ['s3','s4','s5'].includes(item.id))}`,
      );
      await page.evaluate('window.__holdRead = true');
      await page.evaluate(`window.__changeListeners[0]({type: 'changed', documentId: 'doc-1'})`);
      await until(
        async () => Number(await page.evaluate('window.__pendingReads.length')) === 1,
        'the change did not start a pending read',
      );
      assert.equal(
        await page.evaluate(`document.querySelector('.space-card-large-primary')?.disabled`),
        true,
      );
      await page.evaluate(`document.querySelector('.space-card-large-primary').click()`);
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(await page.evaluate('window.__approvals.length'), 0);

      // A failed read stays unavailable and disabled until a successful reload.
      await page.evaluate(
        `window.__pendingReads[0].reject(Object.assign(new Error('offline'), {code: 'REQUEST_FAILED'}))`,
      );
      await until(
        async () =>
          String(
            await page.evaluate(`document.querySelector('.space-card-large')?.textContent || ''`),
          ).includes('card.unavailable'),
        'the failed read did not leave the card unavailable',
      );
      assert.equal(
        await page.evaluate(`document.querySelector('.space-card-large-primary')?.disabled`),
        true,
      );
      await page.evaluate('window.__holdRead = false');
      await page.evaluate(
        `[...document.querySelectorAll('.space-card-large-foot button')].find((item) => item.textContent === 'card.reload').click()`,
      );
      await until(
        async () =>
          Number(
            await page.evaluate(`document.querySelectorAll('.space-card-change-details').length`),
          ) === 3,
        'the successful reload did not show the remaining three changes',
      );
      assert.equal(
        await page.evaluate(`document.querySelector('.space-card-large-primary')?.disabled`),
        false,
      );

      // A late approval reply must not overwrite a newer read that already won.
      await page.evaluate('window.__holdApproval = true');
      await page.evaluate(`document.querySelector('.space-card-large-primary').click()`);
      await until(
        async () => Number(await page.evaluate('window.__pendingApprovals.length')) === 1,
        'the approval request did not start',
      );
      await page.evaluate(
        `window.__doc = {...window.__doc, version: 3, revision: 3, suggestions: window.__doc.suggestions.filter((item) => ['s4','s5'].includes(item.id))}`,
      );
      await page.evaluate(`window.__changeListeners[0]({type: 'changed', documentId: 'doc-1'})`);
      await until(
        async () =>
          Number(
            await page.evaluate(`document.querySelectorAll('.space-card-change-details').length`),
          ) === 2,
        'the newer read did not show the latest two changes',
      );
      await page.evaluate(
        `window.__pendingApprovals[0].resolve({status: 'settled', decision: {phase: 'accepted', data: {docId: 'doc-1', accepted: 3, failed: 0}}})`,
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(
        await page.evaluate(`document.querySelectorAll('.space-card-change-details').length`),
        2,
        'a late approval reply rolled the card back to an older snapshot',
      );
      assert.equal(await page.evaluate('window.__doc.revision'), 3);
    });
  },
);
