import test from 'node:test';
import assert from 'node:assert/strict';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';

const entry = `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {createReviewCardBody} from './adapters/dsh/client/review-card.tsx';
  import {IndexedDbReviewStorage} from './packages/storage-indexeddb/index.ts';
  import {ReviewKernel} from './packages/review-core/index.ts';
  import {createHostApi} from './packages/host-api/src/index.ts';
  import {createReviewApi} from './packages/adapter-contract/src/index.ts';

  window.__raceOnce = false;
  const kernel = new ReviewKernel(new IndexedDbReviewStorage());
  const host = createHostApi({
    kernel,
    prompt: async () => ({accepted: true}),
    resolveTarget: async () => ({sessionId: 'session-1'}),
  });
  window.__host = host;
  window.__kernel = kernel;
  const listeners = new Set();
  window.__emitChange = (docId) => {
    for (const listener of listeners) listener({type: 'changed', documentId: docId});
  };
  (async () => {
    const created = await host.dispatch('createDocument', {
      content: 'one two three four five', operationId: 'real-card-create',
    });
    const docId = created.id;
    window.__docId = docId;
    const proposals = [];
    for (const [index, item] of [
      {from: 0, to: 3, expected: 'one', replacement: 'ONE'},
      {from: 4, to: 7, expected: 'two', replacement: 'TWO'},
      {from: 8, to: 13, expected: 'three', replacement: 'THREE'},
      {from: 14, to: 18, expected: 'four', replacement: 'FOUR'},
      {from: 19, to: 23, expected: 'five', replacement: 'FIVE'},
    ].entries()) {
      proposals.push(await kernel.propose({
        docId, baseVersion: 0, ...item, operationId: 'real-card-propose-' + index,
      }));
    }
    const ids = proposals.map((item) => String(item.suggestion.id));
    window.__ids = ids;
    const request = async (method, args, options) => host.dispatch(method, args, options);
    const approve = async (action, payload) => {
      if (action !== 'accept-all') return {status: 'refused', reason: 'unavailable'};
      if (window.__raceOnce) {
        window.__raceOnce = false;
        await host.dispatch('decide', {
          docId,
          suggestionId: ids[2],
          decision: 'accept',
          operationId: 'real-card-race-other-window',
        });
      }
      try {
        const result = await host.dispatch('decideBatch', {
          docId,
          revision: payload.revision,
          suggestionIds: payload.suggestionIds,
          operationId: 'real-card:' + payload.revision + ':' + payload.suggestionIds.join('.'),
        });
        const accepted = result.results.filter((item) => item.status === 'accepted').length;
        return accepted === payload.suggestionIds.length
          ? {status: 'settled', decision: {phase: 'accepted', data: {docId, accepted, failed: 0}}}
          : {status: 'refused', reason: 'changed'};
      } catch (error) {
        const code = error && error.code;
        return {
          status: 'refused',
          reason: code === 'VERSION_CONFLICT' || code === 'DECISION_CONFLICT' ? 'changed' : 'unavailable',
        };
      }
    };
    const reviewApi = createReviewApi({
      request,
      subscribeChanges: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    });
    const adapter = {
      reviewApi,
      navigation: {},
    };
    const t = (key, vars) => vars ? key + ':' + JSON.stringify(vars) : key;
    const Body = createReviewCardBody({adapter, t});
    createRoot(document.getElementById('root')).render(
      <Body
        proposal={{cardId: 'real-card', details: {docId, suggestionIds: ids}}}
        act={approve}
      />,
    );
  })().catch((error) => {
    window.__errors.push(String(error && error.stack || error));
  });
`;

test(
  'client to host to kernel approval rejects a race and then submits the rechecked snapshot',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 60000 },
  async () => {
    await withBrowserPage(entry, async (page) => {
      await until(
        async () =>
          Number(
            await page.evaluate(`document.querySelectorAll('.space-card-change-details').length`),
          ) === 5,
        'the real-kernel card did not render five changes',
      );

      // Another window accepts two suggestions and the change feed updates the card.
      await page.evaluate(`(async () => {
        await window.__host.dispatch('decide', {docId: window.__docId, suggestionId: window.__ids[0], decision: 'accept', operationId: 'other-window-1'});
        await window.__host.dispatch('decide', {docId: window.__docId, suggestionId: window.__ids[1], decision: 'accept', operationId: 'other-window-2'});
        window.__emitChange(window.__docId);
      })()`);
      await until(
        async () =>
          Number(
            await page.evaluate(`document.querySelectorAll('.space-card-change-details').length`),
          ) === 3,
        'the card did not recount the remaining three changes',
      );

      // Another change lands between the user's confirmation and the transaction.
      await page.evaluate('window.__raceOnce = true');
      await page.evaluate(`document.querySelector('.space-card-large-primary').click()`);
      await until(
        async () =>
          String(
            await page.evaluate(`document.querySelector('.space-card-large')?.textContent || ''`),
          ).includes('card.changed'),
        'the race was not reported for rechecking',
      );
      await until(
        async () =>
          Number(
            await page.evaluate(`document.querySelectorAll('.space-card-change-details').length`),
          ) === 2,
        'the card did not show the latest two remaining changes',
      );
      const afterRace = await page.evaluate(
        `window.__host.dispatch('readDocument', {docId: window.__docId})`,
      );
      assert.equal((afterRace as { content: string }).content, 'ONE TWO THREE four five');
      assert.deepEqual(
        (afterRace as { suggestions: Array<{ id: string }> }).suggestions.map((item) => item.id),
        [await page.evaluate('window.__ids[3]'), await page.evaluate('window.__ids[4]')],
      );

      // Confirming the rechecked snapshot writes the exact remaining two IDs.
      await page.evaluate(`document.querySelector('.space-card-large-primary').click()`);
      await until(
        async () =>
          Number(
            await page.evaluate(`document.querySelectorAll('.space-card-change-details').length`),
          ) === 0,
        'the confirmed remaining two suggestions were not applied',
      );
      const final = await page.evaluate(
        `window.__host.dispatch('readDocument', {docId: window.__docId})`,
      );
      assert.equal((final as { content: string }).content, 'ONE TWO THREE FOUR FIVE');
      assert.equal((final as { suggestions: unknown[] }).suggestions.length, 0);
      assert.equal((final as { editable: boolean }).editable, true);
    });
  },
);
