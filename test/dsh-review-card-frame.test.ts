import test from 'node:test';
import assert from 'node:assert/strict';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';

const entry = `
  import React from 'react';
  import {createRoot} from 'react-dom/client';
  import {createReviewCardBody} from './adapters/dsh/client/review-card.tsx';

  window.__requests = [];
  const adapter = {
    reviewApi: {
      request: async (method) => {
        window.__requests.push(method);
        return {
          id: 'doc-1', title: 'Review card', version: 1, revision: 1,
          suggestions: [{
            id: 's1', status: 'pending', baseVersion: 1, from: 0, to: 3,
            expected: 'old', replacement: 'new',
            explanation: 'why '.repeat(80), order: 0,
          }],
        };
      },
      subscribeChanges: () => () => {},
    },
    navigation: {},
  };
  const closureT = (key) => 'closure:' + key;
  const frameT = (key, vars) => vars ? 'frame:' + key + ':' + JSON.stringify(vars) : 'frame:' + key;
  const Body = createReviewCardBody({adapter, t: closureT});
  function Folded({text, expandLabel, collapseLabel}) {
    return (
      <div data-testid="folded" data-expand={expandLabel} data-collapse={collapseLabel}>
        {text}
      </div>
    );
  }
  createRoot(document.getElementById('root')).render(
    <>
      <div data-testid="valid">
        <Body
          proposal={{cardId: 'card-1', details: {docId: 'doc-1', suggestionIds: ['s1']}}}
          summary={<span data-testid="shared-summary">shared summary</span>}
          fallback={<div data-testid="shared-fallback">shared fallback</div>}
          Folded={Folded}
          t={frameT}
          act={async () => ({status: 'refused', reason: 'unavailable'})}
        />
      </div>
      <div data-testid="invalid">
        <Body
          proposal={{cardId: 'card-2', details: {docId: 'doc-1', suggestionIds: []}}}
          summary={<span data-testid="invalid-summary">should not render</span>}
          fallback={<div data-testid="shared-fallback-invalid">shared fallback invalid</div>}
          t={frameT}
          act={async () => ({status: 'refused', reason: 'unavailable'})}
        />
      </div>
    </>,
  );
`;

test(
  'a review card uses the shared summary, folded text and fallback from the action-card frame',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 60000 },
  async () => {
    await withBrowserPage(entry, async (page) => {
      await until(
        async () =>
          Number(
            await page.evaluate(`document.querySelectorAll('.space-card-change-details').length`),
          ) === 1,
        'the valid review card did not render',
      );

      assert.equal(
        await page.evaluate(
          `document.querySelector('[data-testid="valid"] [data-testid="shared-summary"]') !== null`,
        ),
        true,
      );
      assert.equal(
        await page.evaluate(
          `document.querySelector('[data-testid="invalid"] [data-testid="shared-fallback-invalid"]') !== null`,
        ),
        true,
      );
      assert.equal(
        await page.evaluate(
          `document.querySelector('[data-testid="invalid"] .space-card-large') === null`,
        ),
        true,
      );
      assert.equal(
        await page.evaluate(
          `document.querySelector('[data-testid="invalid"] [data-testid="invalid-summary"]') === null`,
        ),
        true,
      );

      const folded = JSON.parse(
        String(
          await page.evaluate(`JSON.stringify((() => {
            const node = document.querySelector('[data-testid="valid"] [data-testid="folded"]');
            return node === null ? null : {
              text: node.textContent,
              expand: node.getAttribute('data-expand'),
              collapse: node.getAttribute('data-collapse'),
            };
          })())`),
        ),
      ) as { text: string; expand: string; collapse: string } | null;
      assert.ok(folded);
      assert.equal(folded.expand, 'frame:card.expand');
      assert.equal(folded.collapse, 'frame:card.collapse');
      assert.match(folded.text, /^why why /);
      assert.equal(await page.evaluate('window.__requests.length'), 1);
    });
  },
);
