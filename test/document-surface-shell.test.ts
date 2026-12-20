import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromeBinary, until, withBrowserPage, type BrowserPage } from './support/browser.ts';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = (relative: string) => readFile(path.join(root, relative), 'utf8');
const [documentView, sidebar, css] = await Promise.all([
  source('packages/review-ui/src/SpaceDocumentView.tsx'),
  source('packages/review-ui/src/SpaceSidebar.tsx'),
  source('packages/review-ui/src/space.css'),
]);

test('both surfaces mount the same document shell and scroll container', () => {
  // The Sidebar used to keep its own scrolling <main>; sharing the page shell is
  // what keeps the docked editor toolbar, the sticky rails and scroll restore on
  // one geometry. A second main class is how the toolbar ended up parked above
  // the scrollport and clipped.
  assert.match(documentView, /<main className="space-main">/);
  assert.doesNotMatch(documentView, /space-sidebar-main/);
  assert.doesNotMatch(sidebar, /space-sidebar-main/);
  assert.doesNotMatch(css, /\.space-sidebar-main\b/);
});

test('the Sidebar does not opt the paper wrapper out of scrolling', () => {
  // The wrapper owns the one scroll container in both surfaces. A Sidebar
  // override that grows it (`flex:none`) or lets it overflow (`overflow:visible`)
  // moves the scrollport to <main> and invalidates every sticky offset inside.
  assert.match(css, /\.space-paper-wrap \{[^}]*overflow:auto/);
  assert.doesNotMatch(css, /\.space-sidebar-app \.space-paper-wrap\s*\{[^}]*overflow:\s*visible/);
  assert.doesNotMatch(css, /\.space-sidebar-app \.space-paper-wrap\s*\{[^}]*flex:\s*none/);
});

test('the docked editor toolbar keeps one sticky geometry for both surfaces', () => {
  // The negative sticky inset cancels the page wrapper's own scroll padding. That
  // only holds while the wrapper is the scroll container, so a per-surface inset
  // would reintroduce the clipped toolbar in the Sidebar.
  assert.match(
    css,
    /\.space-app \.space-editor-toolbar-host \{[^}]*position:sticky[^}]*inset-block-start:-40px/,
  );
  assert.doesNotMatch(css, /\.space-sidebar-app \.space-editor-toolbar-host/);
});

function surfaceEntry(surface: 'page' | 'sidebar'): string {
  return `
    import React from 'react';
    import {createRoot} from 'react-dom/client';
    import {SpaceApp} from './packages/review-ui/src/SpaceApp.tsx';
    import {SpaceSidebarDocument} from './packages/review-ui/src/SpaceSidebar.tsx';
    const style = document.createElement('style');
    style.textContent = 'html,body,#root{block-size:100%;margin:0;overflow:hidden}';
    document.head.append(style);
    const content = '# Long document\\n\\n' + Array.from(
      {length: 90},
      (_, index) => 'Paragraph ' + (index + 1) + ': ' + 'CoSpace document review content '.repeat(8),
    ).join('\\n\\n');
    const summary = {
      id: 'doc-1', title: 'Long document', version: 0, revision: 1,
      createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    };
    const documentState = {
      ...summary,
      content,
      suggestions: [],
      comments: [],
      editable: true,
    };
    const tree = {
      documents: [summary],
      nodes: [{
        id: 'node-1', kind: 'document', documentId: 'doc-1', parentId: null, sortOrder: 0,
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      }],
      treeRevision: 1,
    };
    const request = async (method, args) => {
      if (method === 'getTreeSnapshot') return structuredClone(tree);
      if (method === 'getDocumentSummaries') return structuredClone([summary]);
      if (method === 'readDocument') return structuredClone(documentState);
      if (method === 'updateDocument')
        return {...documentState, version: documentState.version + 1, content: args.content};
      if (method === 'listSuggestions' || method === 'listComments') return [];
      if (method === 'getUser') return null;
      return {};
    };
    const adapter = {
      capabilities: {available: []},
      reviewApi: {request},
      conversation: {},
      clipboard: {},
      navigation: {
        getDocumentId: () => 'doc-1',
        setDocumentId: () => {},
        subscribeDocumentId: () => () => {},
      },
    };
    const t = (key) => key;
    const root = createRoot(document.getElementById('root'));
    ${
      surface === 'page'
        ? 'root.render(<SpaceApp adapter={adapter} t={t} />);'
        : 'root.render(<SpaceSidebarDocument useTabInfo={() => ({tab: {contentId: "cospace://document/doc-1"}})} adapter={adapter} t={t} />);'
    }
  `;
}

interface ScrollGeometry {
  ready: boolean;
  overflowY: string;
  mainOverflow: string;
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  isEditing: boolean;
  bounds: { left: number; top: number; right: number; bottom: number };
  viewport: { width: number; height: number };
}

async function scrollGeometry(page: BrowserPage): Promise<ScrollGeometry> {
  return JSON.parse(
    String(
      await page.evaluate(`JSON.stringify((() => {
        const wrap = document.querySelector('.space-paper-wrap');
        const main = document.querySelector('.space-main');
        if (!wrap || !main) return {ready: false};
        const rect = wrap.getBoundingClientRect();
        return {
          ready: true,
          overflowY: getComputedStyle(wrap).overflowY,
          mainOverflow: getComputedStyle(main).overflow,
          scrollTop: wrap.scrollTop,
          scrollHeight: wrap.scrollHeight,
          clientHeight: wrap.clientHeight,
          isEditing: Boolean(document.querySelector('.space-editor-toolbar-host')),
          bounds: {left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom},
          viewport: {width: innerWidth, height: innerHeight},
        };
      })())`),
    ),
  ) as ScrollGeometry;
}

async function wheelTo(
  page: BrowserPage,
  direction: 1 | -1,
  message: string,
): Promise<ScrollGeometry> {
  let geometry = await scrollGeometry(page);
  const x = Math.round((geometry.bounds.left + geometry.bounds.right) / 2);
  const y = Math.round((geometry.bounds.top + geometry.bounds.bottom) / 2);
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const deltaY = Math.max(240, Math.round(geometry.clientHeight * 0.8)) * direction;
    await page.wheel({ x, y, deltaY });
    await new Promise((resolve) => setTimeout(resolve, 30));
    geometry = await scrollGeometry(page);
    if (
      direction > 0
        ? geometry.scrollTop + geometry.clientHeight >= geometry.scrollHeight - 2
        : geometry.scrollTop <= 1
    )
      return geometry;
  }
  throw new Error(message);
}

const viewports = [
  { name: 'wide', width: 1440, height: 900 },
  { name: 'narrow', width: 420, height: 720 },
] as const;

for (const surface of ['page', 'sidebar'] as const) {
  for (const viewport of viewports) {
    test(
      `${surface} surface scrolls and keeps the editor toolbar visible at ${viewport.name} width`,
      {
        skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN',
        timeout: 90_000,
      },
      async () => {
        await withBrowserPage(surfaceEntry(surface), async (page) => {
          await page.setViewport(viewport.width, viewport.height);
          await until(async () => {
            const geometry = await scrollGeometry(page);
            return (
              geometry.ready &&
              geometry.scrollTop === 0 &&
              geometry.scrollHeight > geometry.clientHeight + 400
            );
          }, 'The long document did not mount its scroll container');
          await until(
            async () =>
              Number(await page.evaluate(`document.querySelectorAll('.space-paper p').length`)) >=
              80,
            'The long document did not render its paragraphs',
          );
          const start = await scrollGeometry(page);
          assert.equal(start.viewport.width, viewport.width);
          assert.equal(start.viewport.height, viewport.height);
          assert.ok(
            ['auto', 'scroll'].includes(start.overflowY),
            `Expected a scrollable paper wrapper, received overflow-y: ${start.overflowY}`,
          );
          assert.equal(start.mainOverflow, 'hidden');
          const bottom = await wheelTo(
            page,
            1,
            'Mouse wheel did not reach the end of the document',
          );
          assert.ok(bottom.scrollTop > 0);
          assert.equal(
            await page.evaluate(`(() => {
              const wrap = document.querySelector('.space-paper-wrap').getBoundingClientRect();
              const paragraphs = document.querySelectorAll('.space-paper p');
              const last = paragraphs[paragraphs.length - 1].getBoundingClientRect();
              return String(last.bottom <= wrap.bottom + 2 && last.bottom >= wrap.top);
            })()`),
            'true',
            'The final paragraph is not visible after scrolling to the end',
          );
          const top = await wheelTo(page, -1, 'Mouse wheel did not return to the top');
          assert.ok(top.scrollTop <= 1);
          assert.equal(
            await page.evaluate(`(() => {
              const wrap = document.querySelector('.space-paper-wrap').getBoundingClientRect();
              const first = document.querySelector('.space-paper p').getBoundingClientRect();
              return String(first.top >= wrap.top - 2 && first.top <= wrap.bottom);
            })()`),
            'true',
            'The first paragraph is not visible after scrolling back to the top',
          );

          await page.evaluate(`document.querySelector('.space-mode-switch').click(); 'clicked'`);
          await until(
            async () =>
              Boolean(
                await page.evaluate(
                  `Boolean(document.querySelector('.space-editor-toolbar-host .milkdown-top-bar')) && Boolean(document.querySelector('.ProseMirror'))`,
                ),
              ),
            'The editor toolbar did not render in edit mode',
          );
          const editingBottom = await wheelTo(
            page,
            1,
            'Mouse wheel did not reach the end while editing',
          );
          assert.equal(editingBottom.isEditing, true);
          const toolbar = JSON.parse(
            String(
              await page.evaluate(`JSON.stringify((() => {
                const wrap = document.querySelector('.space-paper-wrap');
                const host = document.querySelector('.space-editor-toolbar-host');
                const bar = document.querySelector('.milkdown-top-bar');
                const headingButton = bar?.querySelector('.top-bar-heading-button');
                if (!wrap || !host || !bar || !headingButton) return {ready: false};
                const wrapRect = wrap.getBoundingClientRect();
                const barRect = bar.getBoundingClientRect();
                const barPoint = document.elementFromPoint(
                  Math.min(innerWidth - 2, Math.max(2, (barRect.left + barRect.right) / 2)),
                  Math.min(innerHeight - 2, Math.max(2, (barRect.top + barRect.bottom) / 2)),
                );
                const controls = [...bar.querySelectorAll('button')].map((control, index) => {
                  const rect = control.getBoundingClientRect();
                  const point = document.elementFromPoint(
                    (rect.left + rect.right) / 2,
                    (rect.top + rect.bottom) / 2,
                  );
                  return {
                    index,
                    left: rect.left,
                    top: rect.top,
                    right: rect.right,
                    bottom: rect.bottom,
                    width: rect.width,
                    height: rect.height,
                    disabled: control.disabled,
                    insideBar:
                      rect.left >= barRect.left - 2 &&
                      rect.right <= barRect.right + 2 &&
                      rect.top >= barRect.top - 2 &&
                      rect.bottom <= barRect.bottom + 2,
                    insideWrap:
                      rect.left >= wrapRect.left - 2 &&
                      rect.right <= wrapRect.right + 2 &&
                      rect.top >= wrapRect.top - 2 &&
                      rect.bottom <= wrapRect.bottom + 2,
                    hit: Boolean(point && (control === point || control.contains(point))),
                  };
                });
                const headingRect = headingButton.getBoundingClientRect();
                return {
                  ready: true,
                  hostPosition: getComputedStyle(host).position,
                  scrollTop: wrap.scrollTop,
                  wrap: {left: wrapRect.left, top: wrapRect.top, right: wrapRect.right, bottom: wrapRect.bottom},
                  bar: {left: barRect.left, top: barRect.top, right: barRect.right, bottom: barRect.bottom, width: barRect.width, height: barRect.height},
                  barVisible: Boolean(barPoint && (bar === barPoint || bar.contains(barPoint))),
                  controls,
                  heading: {
                    x: (headingRect.left + headingRect.right) / 2,
                    y: (headingRect.top + headingRect.bottom) / 2,
                  },
                };
              })())`),
            ),
          ) as {
            ready: boolean;
            hostPosition: string;
            scrollTop: number;
            wrap: { left: number; top: number; right: number; bottom: number };
            bar: {
              left: number;
              top: number;
              right: number;
              bottom: number;
              width: number;
              height: number;
            };
            barVisible: boolean;
            controls: {
              index: number;
              left: number;
              top: number;
              right: number;
              bottom: number;
              width: number;
              height: number;
              disabled: boolean;
              insideBar: boolean;
              insideWrap: boolean;
              hit: boolean;
            }[];
            heading: { x: number; y: number };
          };
          assert.equal(toolbar.ready, true);
          assert.ok(toolbar.scrollTop > 0);
          assert.equal(toolbar.hostPosition, 'sticky');
          assert.ok(toolbar.bar.width > 0 && toolbar.bar.height > 0);
          assert.ok(
            toolbar.bar.top >= toolbar.wrap.top - 2 && toolbar.bar.top < toolbar.wrap.top + 80,
            `Toolbar is not stuck to the top of the scrollport: ${JSON.stringify(toolbar)}`,
          );
          assert.ok(
            toolbar.bar.bottom <= toolbar.wrap.bottom + 2 && toolbar.bar.bottom > toolbar.wrap.top,
            `Toolbar is clipped by the scrollport: ${JSON.stringify(toolbar)}`,
          );
          assert.ok(
            toolbar.bar.left >= toolbar.wrap.left - 2 &&
              toolbar.bar.right <= toolbar.wrap.right + 2,
            `Toolbar is clipped horizontally: ${JSON.stringify(toolbar)}`,
          );
          assert.equal(toolbar.barVisible, true, 'Toolbar is not hit-testable after scrolling');
          assert.ok(toolbar.controls.length >= 10);
          const tail = toolbar.controls[toolbar.controls.length - 1]!;
          const rightmost = toolbar.controls.reduce((best, control) =>
            control.right > best.right ? control : best,
          );
          for (const control of [tail, rightmost])
            assert.equal(
              control.hit &&
                control.insideBar &&
                control.insideWrap &&
                control.width > 0 &&
                control.height > 0,
              true,
              `Toolbar control ${control.index} is clipped or not clickable: ${JSON.stringify(control)}`,
            );
          for (const control of toolbar.controls)
            assert.equal(
              control.insideBar &&
                control.insideWrap &&
                control.hit &&
                control.width > 0 &&
                control.height > 0,
              true,
              `Toolbar control ${control.index} is clipped or not clickable: ${JSON.stringify(control)}`,
            );
          assert.equal(tail.disabled, false);

          await page.click(toolbar.heading);
          await until(
            async () =>
              Boolean(
                await page.evaluate(
                  `Boolean([...document.querySelectorAll('.top-bar-heading-dropdown .top-bar-heading-option')].find((option) => option.textContent.trim() === 'Heading 2'))`,
                ),
              ),
            'A real pointer click did not open the heading menu',
          );
          const headingOption = JSON.parse(
            String(
              await page.evaluate(`JSON.stringify((() => {
                const option = [...document.querySelectorAll('.top-bar-heading-dropdown .top-bar-heading-option')]
                  .find((item) => item.textContent.trim() === 'Heading 2');
                const rect = option.getBoundingClientRect();
                const point = document.elementFromPoint(
                  (rect.left + rect.right) / 2,
                  (rect.top + rect.bottom) / 2,
                );
                return {
                  x: (rect.left + rect.right) / 2,
                  y: (rect.top + rect.bottom) / 2,
                  visible: Boolean(point && (option === point || option.contains(point))),
                };
              })())`),
            ),
          ) as { x: number; y: number; visible: boolean };
          assert.equal(headingOption.visible, true, 'Heading menu option is not clickable');
          await page.click(headingOption);
          await until(
            async () =>
              String(
                await page.evaluate(`document.querySelector('.ProseMirror h2')?.textContent ?? ''`),
              ).includes('Long document'),
            'A real pointer click on the toolbar did not change the editor heading',
          );
          assert.deepEqual(
            JSON.parse(String(await page.evaluate('JSON.stringify(window.__errors)'))),
            [],
          );
        });
      },
    );
  }
}
