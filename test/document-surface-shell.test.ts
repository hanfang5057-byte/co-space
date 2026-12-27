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
    window.originalBody=content;window.probeDoc = documentState;window.bump=()=>{summary.revision=2};
    window.writes=[];
    window.reviewCalls=[];
    window.pngBase64='iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAF0lEQVR42mP+////pts+zJtu+zAwMAAAPtMGthpBSVcAAAAASUVORK5CYII=';
    window.imageAssets=new Map();window.imageCalls=[];window.imageSeq=0;
    let current='doc-1';
    const tree = {
      documents: [summary],
      nodes: [{
        id: 'node-1', kind: 'document', documentId: 'doc-1', parentId: null, sortOrder: 0,
        createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
      }],
      treeRevision: 1,
    };
    const request = async (method, args) => {
      window.reviewCalls.push(method);
      if (method === 'getTreeSnapshot') return structuredClone(tree);
      if (method === 'getDocumentSummaries') return structuredClone([summary]);
      if(method==='readDocument'&&window.pauseRemote){await new Promise(resolve=>window.deliver=resolve);window.pauseRemote=false;window.delivered=true;}
      if (method === 'readDocument') return args.docId==='doc-2'?{...documentState,id:'doc-2',content:'Second document'}:structuredClone(documentState);
      if (method === 'updateDocument'){
        window.writes.push(args.docId);
        if(window.hold)await new Promise(resolve=>window.release=resolve);
        if(window.fail)throw Object.assign(new Error(),{code:window.fail});
        return structuredClone(Object.assign(documentState, {version: documentState.version + 1, content: args.content}));}
      if (method === 'saveImageAsset') {
        window.imageCalls.push({method,args});
        if(window.holdImage) await new Promise(resolve=>{
          (window.pendingImageSaves??=[]).push(resolve);
          window.releaseImage ??= ()=>{window.holdImage=false;(window.pendingImageSaves??[]).splice(0).forEach(unblock=>unblock());};
          window.releaseImageAt ??= (index)=>{const unblock=(window.pendingImageSaves??[]).splice(index,1)[0];if(!window.pendingImageSaves.length)window.holdImage=false;unblock?.();};
        });
        const id=('Asset'+String(++window.imageSeq).padStart(11,'0')).slice(0,16);
        const base64=args.dataBase64;
        const asset={id,ref:'assets/'+id+'.png',docId:args.docId??null,name:args.name??'image.png',mimeType:'image/png',size:Math.floor(base64.length*3/4),createdAt:'2026-01-01T00:00:00.000Z',base64};
        window.imageAssets.set(id,asset);
        const {base64:_data,...info}=asset;
        return info;
      }
      if (method === 'readImageAsset') return window.imageAssets.get(args.id)??null;

      if (method === 'listSuggestions' || method === 'listComments') return [];
      if (method === 'getUser') return null;
      return {};
    };
    const adapter = {
      capabilities: {available: ['documents.changes.subscribe']},
      reviewApi: {request,subscribeChanges(fn){window.feed=fn;return ()=>{}}},
      conversation: {},
      clipboard: {},
      navigation: {
        getDocumentId: () => current,
        setDocumentId: id => {current=id},
        subscribeDocumentId: fn => {window.navigate=id=>{current=id;fn()};return ()=>{}},
      },
    };
    import {translate,en} from './packages/review-ui/src/locale.ts'; const t=(key,vars)=>translate(en,key,vars);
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
                  `Boolean(document.querySelector('.space-editor-toolbar-host .space-format-bar')) && Boolean(document.querySelector('.ProseMirror'))`,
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
                const bar = document.querySelector('.space-format-bar');
                const headingButton = bar?.querySelector('.space-format-heading');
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
          assert.ok(toolbar.controls.length >= (toolbar.bar.width >= 530 ? 10 : 4));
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
                  `Boolean([...document.querySelectorAll('.space-format-menu button')].find((option) => option.textContent.trim() === 'Heading 2'))`,
                ),
              ),
            'A real pointer click did not open the heading menu',
          );
          const headingOption = JSON.parse(
            String(
              await page.evaluate(`JSON.stringify((() => {
                const option = [...document.querySelectorAll('.space-format-menu button')]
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

test(
  'immediate return to review preserves the final input without normalizing untouched documents',
  { skip: !chromeBinary, timeout: 30000 },
  async () => {
    await withBrowserPage(surfaceEntry('page'), async (page) => {
      const toggle = () =>
        page.evaluate("document.querySelector('.space-mode-switch').click(); true");
      for (const edit of [false, true]) {
        await until(
          async () =>
            Boolean(
              await page.evaluate(
                "document.querySelectorAll('.space-paper p').length >= 80 && !document.querySelector('.ProseMirror')",
              ),
            ),
          'review',
        );
        await toggle();
        await until(
          async () => Boolean(await page.evaluate("!!document.querySelector('.ProseMirror p')")),
          'edit',
        );
        if (edit)
          await page.evaluate(
            `const p=document.querySelector('.ProseMirror p');p.closest('.ProseMirror').focus();getSelection().collapse(p.firstChild,0);document.execCommand('insertText',false,'中文');document.querySelector('.space-mode-switch').click();true`,
          );
        else await toggle();
        await until(
          async () =>
            Boolean(
              await page.evaluate(
                "!document.querySelector('.ProseMirror') && document.querySelectorAll('.space-paper p').length >= 80",
              ),
            ),
          'back',
        );
        assert.equal(await page.evaluate('window.probeDoc.version'), Number(edit));
        if (edit)
          assert.equal(
            await page.evaluate(
              "document.querySelector('.space-paper p').textContent.startsWith('中文')",
            ),
            true,
          );
      }
    });
  },
);

test(
  'formatting keeps the selection, supports mixed ranges, history, paste and table insertion',
  { skip: !chromeBinary, timeout: 30000 },
  async () => {
    await withBrowserPage(surfaceEntry('page'), async (page) => {
      await page.setViewport(1440, 900);
      await until(
        async () =>
          Boolean(await page.evaluate("document.querySelectorAll('.space-paper p').length >= 80")),
        'review',
      );
      await page.evaluate(`document.querySelector('.space-mode-switch').click();true`);
      await until(
        async () =>
          Boolean(
            await page.evaluate("!!document.querySelector('.space-format-bar [aria-label=Bold]')"),
          ),
        'toolbar',
      );
      await page.evaluate(`
 window.pick=(n)=>{
 const el=document.querySelector('.ProseMirror p');
 el.closest('.ProseMirror').focus();
 const range=document.createRange();range.selectNodeContents(el);
 if(n)range.setEnd(el.firstChild,n);
 getSelection().removeAllRanges();getSelection().addRange(range)
 };
 window.runTool=label=>document.querySelector('.space-format-bar [aria-label="'+label+'"]').click();
 pick(4);true`);
      const wait = async (expression: string) =>
        until(async () => Boolean(await page.evaluate(expression)), expression);
      await wait("getSelection().toString()==='Para'");
      await page.evaluate("runTool('Bold');true");
      await wait("document.querySelector('.ProseMirror p strong')?.textContent==='Para'");
      await page.evaluate(
        `const head=document.querySelector('.ProseMirror h1');const para=document.querySelector('.ProseMirror p');getSelection().setBaseAndExtent(head.firstChild,0,para,1);true`,
      );
      await wait("document.querySelector('.space-format-heading').textContent==='Mixed'");
      await page.evaluate('pick();true');
      await wait(
        "document.querySelector('[aria-label=Bold]').getAttribute('aria-pressed')==='mixed'",
      );
      await page.evaluate("runTool('Bold');true");
      await wait(
        "document.querySelector('[aria-label=Bold]').getAttribute('aria-pressed')==='true'",
      );
      await page.evaluate("runTool('Undo');true");
      await wait(
        "document.querySelector('[aria-label=Bold]').getAttribute('aria-pressed')==='mixed'",
      );
      await page.evaluate("runTool('Redo');true");
      await wait(
        "document.querySelector('[aria-label=Bold]').getAttribute('aria-pressed')==='true'",
      );
      await page.evaluate(
        `const data=new DataTransfer();data.setData('text/html','<p><em>Example</em> <a href="https://example.org/">Link</a></p>');document.querySelector('.ProseMirror').dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));true`,
      );
      await wait(
        "document.querySelector('.ProseMirror em')?.textContent==='Example' && !!document.querySelector('.ProseMirror a')",
      );
      await page.evaluate("runTool('Task list');true");
      await wait("!!document.querySelector('.ProseMirror li')");
      await page.evaluate("runTool('Undo');true");
      await wait("!document.querySelector('.ProseMirror li')");
      await page.evaluate("runTool('Insert table');true");
      await wait("document.querySelectorAll('.ProseMirror tr').length===3");
      await page.evaluate(
        `const last=document.querySelector('.ProseMirror tr:last-child td:last-child p');getSelection().collapse(last,0);true`,
      );
      await page.evaluate(
        `document.querySelector('.ProseMirror').dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',keyCode:9,bubbles:true,cancelable:true}));true`,
      );
      assert.equal(await page.evaluate("document.querySelectorAll('.ProseMirror tr').length"), 4);
      await page.evaluate(
        `const d=new DataTransfer();d.setData('text/html','<table><tr><td colspan="2">Merged</td></tr><tr><td>Left</td><td>Right</td></tr></table>');document.querySelector('.ProseMirror').dispatchEvent(new ClipboardEvent('paste',{clipboardData:d,bubbles:true,cancelable:true}));true`,
      );
      await wait("!!document.querySelector('.space-milkdown-root + [role=status]')");
      assert.equal(
        await page.evaluate("document.querySelector('.ProseMirror').textContent.includes('Right')"),
        true,
      );
      await page.evaluate("document.querySelector('.space-mode-switch').click();true");
      await wait(
        "!document.querySelector('.ProseMirror') && !!document.querySelector('.space-paper table')",
      );
      assert.equal(
        await page.evaluate(
          "['Example','[Link](https://example.org/)','Merged','Left','Right'].every(term=>probeDoc.content.includes(term))",
        ),
        true,
      );
      await page.evaluate("document.querySelector('.space-mode-switch').click();true");
      await wait("!!document.querySelector('.ProseMirror table')");
      assert.equal(
        await page.evaluate(
          "['Example','Merged','Left','Right'].every(term=>document.querySelector('.ProseMirror').textContent.includes(term))",
        ),
        true,
      );
      assert.equal(await page.evaluate('JSON.stringify(window.__errors)'), '[]');
    });
  },
);

for (const destination of [
  'home',
  'document',
  'pending',
  'failure',
  'unknown',
  'composition',
  'undo',
]) {
  test(
    'editor guard protects immediate navigation: ' + destination,
    { skip: !chromeBinary, timeout: 30000 },
    async () => {
      await withBrowserPage(surfaceEntry('page'), async (page) => {
        const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
        await wait("document.querySelectorAll('.space-paper p').length>=80");
        await page.evaluate("document.querySelector('.space-mode-switch').click();true");
        await wait("!!document.querySelector('.ProseMirror p')");
        await page.evaluate(`
 (()=>{const p=document.querySelector('.ProseMirror p'),el=p.closest('.ProseMirror');
 el.focus();getSelection().collapse(p.firstChild,0);document.dispatchEvent(new Event("selectionchange"));
 window.typeText=txt=>document.execCommand('insertText',false,txt);
 const scenario='${destination}';
 if(scenario==='composition')el.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
 if(scenario==='document'){
 const data=new DataTransfer();data.setData('text/plain','新增');
 el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
 }else typeText('新增');
 if(scenario==='undo')return true;
 window.hold=scenario==='pending';window.fail=scenario==='failure'?'VERSION_CONFLICT':scenario==='unknown'?'INVALID_RESPONSE':null;
 if(scenario==='home') document.querySelector('.space-back').click();else window.navigate('doc-2');
 return true})()`);
        if (destination === 'undo') {
          await wait("!!document.querySelector('[aria-label=Undo]:enabled')");
          await page.evaluate(
            "document.querySelector('[aria-label=Undo]').click();window.navigate('doc-2');true",
          );
        }
        if (destination === 'pending') {
          await wait('!!window.release');
          await page.evaluate("window.hold=false;typeText('追加');window.release();true");
        }
        if (['failure', 'unknown', 'composition'].includes(destination)) {
          await wait(
            "!!document.querySelector('.ProseMirror p') && document.querySelector('.ProseMirror p').textContent.startsWith('新增')",
          );
          assert.equal(
            await page.evaluate('window.writes.length'),
            destination === 'composition' ? 0 : 1,
          );
          return;
        }
        await wait("!document.querySelector('.ProseMirror')");
        if (destination === 'undo') {
          assert.equal(await page.evaluate('window.writes.length'), 0);
          return;
        }
        assert.equal(
          await page.evaluate(
            "probeDoc.content.split('Paragraph 2:')[1].trimEnd()===originalBody.split('Paragraph 2:')[1].trimEnd() && probeDoc.content.startsWith('# Long document')",
          ),
          true,
        );
        assert.equal(
          await page.evaluate("window.writes.join(',')"),
          destination === 'pending' ? 'doc-1,doc-1' : 'doc-1',
        );
        await page.evaluate("window.navigate('doc-1');true");
        await wait(
          "document.querySelector('.space-paper p')?.textContent.startsWith('" +
            (destination === 'pending' ? '新增追加' : '新增') +
            "')",
        );
      });
    },
  );
}

for (const mode of ['equivalent', 'input', 'composition']) {
  test(
    'editor reconciles remote revision: ' + mode,
    { skip: !chromeBinary, timeout: 30000 },
    async () => {
      await withBrowserPage(surfaceEntry('page'), async (page) => {
        const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
        await wait("window.feed && document.querySelectorAll('.space-paper p').length>=80");
        await page.evaluate("document.querySelector('.space-mode-switch').click();true");
        await wait("!!document.querySelector('.ProseMirror p')");
        await page.evaluate(
          "window.topBefore=document.querySelector('.space-format-bar').getBoundingClientRect().top;true",
        );
        await page.evaluate(
          `window.bump();window.pauseRemote=true;window.feed({type:'changed',documentId:'doc-1',revision:2,kinds:['content']});true`,
        );
        await wait('!!window.deliver');
        await page.evaluate(`
 const mode='${mode}', el=document.querySelector('.ProseMirror');
 window.remote=mode==='equivalent'?probeDoc.content.replace('# Long document','Long document\\n============='):'Remote';
 Object.assign(probeDoc,{content:remote,revision:2,version:1});
 if(mode!=='equivalent'){
 el.focus();getSelection().collapse(el.querySelector('p').firstChild,0);
 if(mode==='composition')el.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));
 document.execCommand('insertText',false,'输入');
 }
 window.deliver();true`);
        await wait('window.delivered');
        if (mode === 'equivalent') {
          await page.evaluate("document.querySelector('.space-mode-switch').click();true");
          await wait("!document.querySelector('.ProseMirror')");
          assert.equal(await page.evaluate('probeDoc.content===remote && writes.length===0'), true);
        } else {
          assert.equal(
            await page.evaluate(
              "document.querySelector('.ProseMirror').textContent.includes('输入')",
            ),
            true,
          );
          await wait("!!document.querySelector('.space-remote-change')");
          assert.equal(
            await page.evaluate(
              "topBefore===document.querySelector('.space-format-bar').getBoundingClientRect().top && document.activeElement===el",
            ),
            true,
          );
          await page.evaluate("document.querySelector('.space-save-popover button').click();true");
          await wait("!document.querySelector('.space-save-popover')");
          await page.evaluate("document.querySelector('.space-save-trigger').click();true");
          await wait("!!document.querySelector('.space-remote-change')");
          if (mode === 'composition') await page.evaluate("window.navigate('doc-2');true");
          assert.equal(await page.evaluate('window.writes.length'), 0);
        }
      });
    },
  );
}

async function writingPage(
  source: string,
  run: (page: BrowserPage) => Promise<void>,
  navigation = '',
  suggestions: unknown[] = [],
  enterEdit = true,
) {
  await withBrowserPage(
    surfaceEntry('page')
      .replace('const root = createRoot', navigation + ';const root = createRoot')
      .replace('      suggestions: [],', `      suggestions: ${JSON.stringify(suggestions)},`)
      .replace(
        'window.probeDoc = documentState;',
        'documentState.content=' + JSON.stringify(source) + ';window.probeDoc = documentState;',
      ),
    async (page) => {
      await page.setViewport(1440, 900);
      await until(
        async () => Boolean(await page.evaluate("!!document.querySelector('.space-mode-switch')")),
        'document loaded',
      );
      if (enterEdit) {
        await page.evaluate("document.querySelector('.space-mode-switch').click();true");
        await until(
          async () =>
            Boolean(
              await page.evaluate(
                "!!document.querySelector('.space-format-bar [aria-label=Link]')",
              ),
            ),
          'editor ready',
        );
      }
      await page.evaluate(`
 window.el=document.querySelector('.ProseMirror');
 window.pick=(selector,start=0,end=start)=>{
 el.focus();const target=selector==='second'?el.querySelectorAll('li p')[1]:el.querySelector(selector);const node=target.firstChild?.nodeType===3?target.firstChild:target;
 getSelection().setBaseAndExtent(node,start,node,end); document.dispatchEvent(new Event('selectionchange'));
 };
 window.key=(key,options={})=>el.dispatchEvent(new KeyboardEvent('keydown',{key,bubbles:true,cancelable:true,...options}));
 window.tool=name=>document.querySelector('.space-format-bar [aria-label="'+name+'"]')?.click();
 window.paste=(html,text='')=>{const d=new DataTransfer();if(html)d.setData('text/html',html);if(text)d.setData('text/plain',text);el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:d,bubbles:true,cancelable:true}))};
 true`);
      await run(page);
      assert.equal(await page.evaluate('window.__errors.length'), 0);
    },
  );
}
const writingOptions = { skip: !chromeBinary, timeout: 30000 };
test(
  'writing keyboard indents lists, exits a code block and preserves literal code',
  writingOptions,
  async () => {
    await writingPage('- Alpha\n- Beta\n\n```js\nfoo\n```', async (page) => {
      // Move before Crepe's newly mounted list items restore their old selection.
      assert.equal(
        await page.evaluate(`
        pick('second',1);key('Tab');
        const nested=!!el.querySelector('li li');
        key('Tab',{shiftKey:true});
        const lifted=!el.querySelector('li li');
        pick('pre code',3);key('Tab');
        new Promise(resolve=>requestAnimationFrame(()=>resolve(nested&&lifted)))
      `),
        true,
      );
      assert.equal(await page.evaluate('getSelection().anchorNode.parentElement.tagName'), 'CODE');
      assert.equal(await page.evaluate("el.querySelector('pre').textContent"), 'foo    ');
      await page.evaluate("paste('<b>bold</b>','**bold**');true");
      assert.equal(await page.evaluate("el.querySelector('pre').textContent"), 'foo    **bold**');
      await page.evaluate("key('Enter',{ctrlKey:true});true");
      assert.equal(
        await page.evaluate("getSelection().anchorNode.parentElement.closest('pre')===null"),
        true,
      );
    });
  },
);
test(
  'link shortcut validates URLs, edits the full link and restores editor focus',
  writingOptions,
  async () => {
    await writingPage('Alpha beta', async (page) => {
      await page.evaluate("pick('p',0,5);key('k',{ctrlKey:true});true");
      const wait = (expr: string) =>
        until(async () => Boolean(await page.evaluate(expr)), expr, 30);
      await wait("!!document.querySelector('.space-link-editor input')");
      await page.evaluate(
        `window.applyHref=value=>{const input=document.querySelector('.space-link-editor input');input.value=value;input.form.requestSubmit()};applyHref('javascript:alert(1)');true`,
      );
      await wait("!!document.querySelector('.space-link-editor [role=alert]')");
      await page.evaluate("applyHref('https://example.org/a');true");
      await wait("el.querySelector('a')?.textContent==='Alpha' && document.activeElement===el");
      await page.evaluate("pick('a',2);tool('Link');true");
      await wait(
        "document.querySelector('.space-link-editor input')?.value==='https://example.org/a'",
      );
      await page.evaluate("applyHref('https://example.org/b');true");
      await wait("el.querySelector('a')?.href==='https://example.org/b'");
      await page.evaluate("pick('a',1);tool('Link');true");
      await wait("!!document.querySelector('.space-link-editor button[data-remove]')");
      await page.evaluate(
        "document.querySelector('.space-link-editor button[data-remove]').click();true",
      );
      await wait("!el.querySelector('a') && el.textContent==='Alpha beta'");
    });
  },
);
test(
  'Word and Docs paste preserves structure, keeps image alt fallback, and drops unsafe links',
  writingOptions,
  async () => {
    await writingPage('Start', async (page) => {
      await page.evaluate(
        `pick('p',5);paste('<b id="docs-internal-guid-x" style="font-weight:normal"><h2>Title</h2><p class="MsoListParagraph" style="mso-list:l0 level1 lfo1"><span style="mso-list:Ignore">1. </span><strong>First</strong></p><p class="MsoListParagraph" style="mso-list:l0 level1 lfo1"><span style="mso-list:Ignore">2. </span>Second</p><p><a href="javascript:alert(1)">Unsafe</a><img src="https://example.invalid/pixel" alt="Diagram"></p></b>');true`,
      );
      await until(
        async () =>
          Boolean(
            await page.evaluate(
              "el.querySelectorAll('ol li').length===2 && el.textContent.includes('Diagram') && !!document.querySelector('.space-paste-notice.is-error')",
            ),
          ),
        'pasted list and alt fallback',
      );
      assert.equal(await page.evaluate("el.querySelectorAll('ol li').length"), 2);
      assert.equal(
        await page.evaluate(
          "el.querySelector('ol strong')?.textContent==='First' && el.querySelector('h2')?.textContent==='Title' && !el.querySelector('a') && !el.querySelector('img') && el.textContent.includes('Diagram') && el.textContent.includes('Unsafe')",
        ),
        true,
      );
      await page.evaluate("document.querySelector('.space-mode-switch').click();true");
      await until(
        async () => Boolean(await page.evaluate("!!document.querySelector('.space-paper ol')")),
        'pasted list survived save',
      );
      assert.equal(
        await page.evaluate(
          "probeDoc.content.includes('**First**') && !probeDoc.content.includes('javascript:')",
        ),
        true,
      );
      assert.equal(
        await page.evaluate(
          "probeDoc.content.includes('Diagram') && !probeDoc.content.includes('example.invalid') && !probeDoc.content.includes('](assets/')",
        ),
        true,
      );
    });
  },
);
test(
  'table tools change rows and columns, undo, and exit to a paragraph',
  writingOptions,
  async () => {
    await writingPage('| A | B |\n| --- | --- |\n| C | D |', async (page) => {
      await page.evaluate("pick('td p',1);true");
      const command = async (name: string) => {
        await page.evaluate("tool('Table tools');true");
        await until(
          async () =>
            Boolean(
              await page.evaluate(
                '!!document.querySelector(\'.space-format-menu [aria-label="' + name + '"]\')',
              ),
            ),
          name,
          30,
        );
        await page.evaluate('tool(' + JSON.stringify(name) + ');true');
      };
      await command('Insert column right');
      assert.equal(await page.evaluate("el.querySelectorAll('th').length"), 3);
      await command('Insert row below');
      assert.equal(await page.evaluate("el.querySelectorAll('tr').length"), 3);
      await command('Delete row');
      assert.equal(await page.evaluate("el.querySelectorAll('tr').length"), 2);
      await page.evaluate("tool('Undo');true");
      assert.equal(await page.evaluate("el.querySelectorAll('tr').length"), 3);
      await command('Exit table');
      assert.equal(await page.evaluate("!!el.querySelector(':scope > p')"), true);
    });
  },
);
test(
  'literal paste and link cancellation leave text and selection intact',
  writingOptions,
  async () => {
    await writingPage('Alpha', async (page) => {
      await page.evaluate("pick('p',0,5);tool('Link');true");
      await until(
        async () =>
          Boolean(await page.evaluate("!!document.querySelector('.space-link-editor input')")),
        'link editor',
      );
      await page.evaluate(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));true",
      );
      await until(
        async () =>
          Boolean(
            await page.evaluate(
              "document.activeElement===el && getSelection().toString()==='Alpha'",
            ),
          ),
        'selection restored',
      );
      await page.evaluate("paste('','**literal**');true");
      assert.equal(await page.evaluate('el.textContent'), '**literal**');
      await page.evaluate("tool('Undo');true");
      assert.equal(await page.evaluate('el.textContent'), 'Alpha');
    });
  },
);
test('table values survive column changes, undo and reopening', writingOptions, async () => {
  await writingPage(
    '| A | B | C |\n| --- | --- | --- |\n| x\\|y | [abc](https://example.org/) | |\n| back\\\\slash | | |',
    async (page) => {
      await page.evaluate("pick('td p',1);true");
      await until(
        async () => Boolean(await page.evaluate("!!el.querySelector('td.space-current-cell')")),
        'active cell',
      );
      await page.evaluate("tool('Table tools');true");
      await until(
        async () =>
          Boolean(
            await page.evaluate('!!document.querySelector(\'[aria-label="Delete column"]\')'),
          ),
        'table menu',
      );
      await page.evaluate("tool('Delete column');true");
      assert.equal(await page.evaluate("el.querySelectorAll('th').length"), 2);
      await page.evaluate("tool('Undo');true");
      assert.equal(await page.evaluate("el.querySelectorAll('th').length"), 3);
      await page.evaluate(
        "pick('td p',0);document.execCommand('insertText',false,'z');key('Enter',{metaKey:true});true",
      );
      await page.evaluate("document.querySelector('.space-mode-switch').click();true");
      await until(
        async () =>
          Boolean(
            await page.evaluate(
              "!document.querySelector('.space-format-bar') && !!document.querySelector('.space-paper table')",
            ),
          ),
        'saved table',
      );
      await page.evaluate("document.querySelector('.space-mode-switch').click();true");
      await until(
        async () => Boolean(await page.evaluate("!!document.querySelector('.ProseMirror td')")),
        'reopened',
      );
      assert.deepEqual(
        await page.evaluate(
          "Array.from(document.querySelectorAll('.ProseMirror td'),n=>n.textContent)",
        ),
        ['zx|y', 'abc', '', 'back\\slash', '', ''],
      );
      assert.equal(
        await page.evaluate("document.querySelector('.ProseMirror td a')?.href"),
        'https://example.org/',
      );
    },
  );
});
test(
  'heading Enter and list Enter continue writing and empty items exit',
  writingOptions,
  async () => {
    await writingPage('## Heading\n\n1. First\n2. Last', async (page) => {
      await page.evaluate("pick('h2',7);key('Enter',{keyCode:13});true");
      assert.equal(await page.evaluate("el.querySelector('h2').nextElementSibling.tagName"), 'P');
      await page.evaluate("pick('second',4);key('Enter',{keyCode:13});true");
      assert.equal(await page.evaluate("el.querySelectorAll('li').length"), 3);
      await page.evaluate("key('Enter',{keyCode:13});true");
      assert.equal(await page.evaluate("el.querySelectorAll('li').length"), 2);
      assert.equal(await page.evaluate("el.querySelector('ol').nextElementSibling.tagName"), 'P');
    });
  },
);
test(
  'web paste keeps a simple table, nested lists and semantic styles in one undo step',
  writingOptions,
  async () => {
    await writingPage('Start', async (page) => {
      await page.evaluate(
        `pick('p',5);paste('<p>Intro</p><ul><li>outer<ul><li><span style="font-weight:700;color:red">inner</span></li></ul></li></ul><table><tr><td>A</td><td>B</td></tr><tr><td>C</td><td>D</td></tr></table>');true`,
      );
      assert.equal(await page.evaluate("el.querySelector('li li strong')?.textContent"), 'inner');
      assert.equal(await page.evaluate("el.querySelectorAll('tr').length"), 2);
      await page.evaluate("tool('Undo');true");
      assert.equal(await page.evaluate('el.textContent'), 'Start');
    });
  },
);
test('pasting task items preserves checked state through save', writingOptions, async () => {
  await writingPage('Start', async (page) => {
    await page.evaluate(
      `pick('p',5);paste('<p>Tasks</p><ul><li data-item-type="task" data-checked="true"><p>Done</p></li><li data-item-type="task" data-checked="false"><p>Next</p></li></ul>');true`,
    );
    await page.evaluate("document.querySelector('.space-mode-switch').click();true");
    await until(
      async () => Boolean(await page.evaluate("!document.querySelector('.space-format-bar')")),
      'saved tasks',
    );
    assert.equal(
      await page.evaluate(
        "probeDoc.content.includes('[x] Done') && probeDoc.content.includes('[ ] Next')",
      ),
      true,
    );
  });
});
test(
  'list Backspace joins items without losing text, ordinary Tab stays available',
  writingOptions,
  async () => {
    await writingPage('- first\n- second\n\nbody', async (page) => {
      await page.evaluate("pick('second');key('Backspace',{keyCode:8});true");
      assert.equal(await page.evaluate("el.querySelectorAll('li').length"), 1);
      assert.equal(
        await page.evaluate("el.querySelector('li .content-dom').textContent"),
        'firstsecond',
      );
      assert.equal(await page.evaluate("pick(':scope > p',1);key('Tab',{keyCode:9})"), true);
    });
  },
);
test(
  'editor shows every fitting tool and only overflows on narrow screens',
  writingOptions,
  async () => {
    await writingPage('Alpha', async (page) => {
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      await page.evaluate("window.bar=document.querySelector('.space-format-bar');true");
      await wait('bar.clientWidth>620');
      assert.equal(
        await page.evaluate('!!bar.querySelector(\'[aria-label="More tools"]\')'),
        false,
      );
      assert.equal(await page.evaluate("!!bar.querySelector('[aria-label=Divider]')"), true);
      for (const width of [320, 600, 960, 104]) {
        await page.evaluate(`bar.style.inlineSize='${width}px';true`);
        await wait(`bar.clientWidth===${width} && bar.scrollWidth<=bar.clientWidth &&
          !!bar.querySelector('[aria-label="More tools"]')===${width < 620}`);
      }
      await page.evaluate("tool('More tools');true");
      await wait("!!bar.querySelector('.space-format-menu [aria-label=Undo]')");
      await page.evaluate("tool('More tools');bar.style.inlineSize='';true");
      await wait("!!bar.querySelector(':scope > [aria-label=Divider]')");
      await page.setViewport(360, 800);
      await wait('!!bar.querySelector(\'[aria-label="More tools"]\')');
      await page.evaluate("tool('More tools');true");
      await wait("!!bar.querySelector('.space-format-menu [aria-label=Divider]')");
      await page.setViewport(1440, 900);
      await wait(
        "!bar.querySelector('.space-format-menu') && !bar.querySelector('[aria-label=\"More tools\"]')",
      );
    });
  },
);
test(
  'the document footer counts words and the outline jumps between headings',
  writingOptions,
  async () => {
    await writingPage('# 总览\n\n第一段\n\n## 第一节\n\n内容 English words', async (page) => {
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      await wait("document.querySelector('.space-wordcount-trigger')?.textContent==='Words12'");
      await page.evaluate("document.querySelector('.space-wordcount-trigger').click();true");
      await wait("!!document.querySelector('.space-wordcount-pop')");
      const breakdown = await page.evaluate(
        "document.querySelector('.space-wordcount-pop')?.textContent",
      );
      assert.match(String(breakdown), /Chinese characters10/);
      assert.match(String(breakdown), /English \/ numeric words2/);
      await page.evaluate(
        "document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));true",
      );
      await wait("!document.querySelector('.space-wordcount-pop')");
      await page.evaluate("document.querySelector('.space-outline-toggle').click();true");
      await wait("document.querySelectorAll('.space-outline-item').length===2");
      assert.deepEqual(
        await page.evaluate(
          "JSON.stringify(Array.from(document.querySelectorAll('.space-outline-item'), item => item.textContent))",
        ),
        JSON.stringify(['总览', '第一节']),
      );
      assert.equal(
        await page.evaluate("document.querySelector('.space-outline-item.is-active')?.textContent"),
        '总览',
      );
      await page.evaluate("document.querySelectorAll('.space-outline-item')[1].click();true");
      await wait("document.querySelector('.space-outline-item.is-active')?.textContent==='第一节'");
      await wait("document.querySelector('.space-paper-wrap').scrollTop>0");
      assert.equal(
        await page.evaluate("document.querySelector('.space-paper-wrap').scrollTop>0"),
        true,
      );
      await page.evaluate("document.querySelector('.space-outline-close').click();true");
      await wait("!document.querySelector('.space-outline-rail')");
    });
  },
);
test(
  'the outline sits left of the paper without hiding the annotation rail',
  writingOptions,
  async () => {
    const suggestions = [
      {
        id: 'suggestion-1',
        status: 'pending',
        baseVersion: 0,
        from: 0,
        to: 0,
        expected: '',
        replacement: '建议',
        order: 1,
        createdAt: '2026-12-24T10:00:00.000Z',
      },
    ];
    await writingPage(
      '# 总览\n\n第一段\n\n## 第一节\n\n内容',
      async (page) => {
        const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
        const settle = () =>
          page.evaluate(
            'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))',
          );
        const layout = async () =>
          JSON.parse(
            String(
              await page.evaluate(`JSON.stringify((()=>{
                const wrap=document.querySelector('.space-paper-wrap');
                const stage=document.querySelector('.space-doc-stage');
                const outline=document.querySelector('.space-outline-rail');
                const paper=document.querySelector('.space-paper');
                const rail=document.querySelector('.space-comment-rail');
                const zoom=parseFloat(getComputedStyle(stage).zoom)||1;
                const wrapStyle=getComputedStyle(wrap);
                const available=wrap.clientWidth-parseFloat(wrapStyle.paddingLeft)-parseFloat(wrapStyle.paddingRight);
                const paperWidth=paper.getBoundingClientRect().width/zoom;
                const railWidth=rail?rail.getBoundingClientRect().width/zoom:0;
                const stageStyle=getComputedStyle(stage);
                const outlineWidth=parseFloat(stageStyle.getPropertyValue('--outline-dock-width'))||180;
                const gap=parseFloat(stageStyle.getPropertyValue('--outline-dock-gap'))||12;
                const required=(outlineWidth+gap+paperWidth+(railWidth?gap+railWidth:0))*zoom;
                const outlineRect=outline?outline.getBoundingClientRect():null;
                const paperRect=paper.getBoundingClientRect();
                const railRect=rail?rail.getBoundingClientRect():null;
                const wrapRect=wrap.getBoundingClientRect();
                const toolbar=document.querySelector('.space-format-bar');
                return {
                  docked:stage.classList.contains('is-outline-docked'),
                  expected:required<=available+1,
                  outline:outlineRect?{left:outlineRect.left,right:outlineRect.right,top:outlineRect.top,bottom:outlineRect.bottom,position:getComputedStyle(outline).position}:null,
                  paper:{left:paperRect.left,right:paperRect.right},
                  rail:railRect?{left:railRect.left,right:railRect.right}:null,
                  wrap:{left:wrapRect.left,right:wrapRect.right},
                  scrollWidth:wrap.scrollWidth,
                  clientWidth:wrap.clientWidth,
                  zoom,
                  toolbar:toolbar?{top:toolbar.getBoundingClientRect().top,bottom:toolbar.getBoundingClientRect().bottom}:null,
                };
              })())`),
            ),
          );
        const settledLayout = async () => {
          await settle();
          await until(async () => {
            const current = await layout();
            return current.docked === current.expected;
          }, 'outline placement settles');
          return layout();
        };
        const assertGeometry = (current: Awaited<ReturnType<typeof layout>>) => {
          assert.ok(current.outline, JSON.stringify(current));
          if (current.docked) {
            assert.ok(current.outline.right <= current.paper.left + 0.5, JSON.stringify(current));
            if (current.rail)
              assert.ok(current.paper.right <= current.rail.left + 0.5, JSON.stringify(current));
            assert.ok(current.scrollWidth <= current.clientWidth + 1, JSON.stringify(current));
          } else {
            assert.equal(current.outline.position, 'fixed', JSON.stringify(current));
            assert.ok(current.outline.left >= current.wrap.left - 0.5, JSON.stringify(current));
            if (current.rail)
              assert.ok(current.outline.right <= current.rail.left + 0.5, JSON.stringify(current));
          }
        };
        const acceptsSuggestion = () =>
          page.evaluate(`(()=>{
            const button=document.querySelector('.space-annotation-action.is-accept');
            const rect=button.getBoundingClientRect();
            return button.contains(document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2));
          })()`);
        await wait("!!document.querySelector('.space-comment-rail .space-annotation-balloon')");
        await page.evaluate("document.querySelector('.space-outline-toggle').click();true");
        await wait("!!document.querySelector('.space-outline-rail')");
        let current = await settledLayout();
        assert.equal(current.docked, true);
        assertGeometry(current);

        // The outline must not cover the suggestion action it sits beside.
        const acceptPoint = JSON.parse(
          String(
            await page.evaluate(`JSON.stringify((()=>{
              const button=document.querySelector('.space-annotation-action.is-accept');
              const rect=button.getBoundingClientRect();
              return {x:rect.left+rect.width/2,y:rect.top+rect.height/2};
            })())`),
          ),
        ) as { x: number; y: number };
        await page.moveMouse(acceptPoint.x, acceptPoint.y);
        await wait(
          "getComputedStyle(document.querySelector('.space-annotation-action.is-accept')).pointerEvents==='auto'",
        );
        assert.equal(await acceptsSuggestion(), true);
        await page.click(acceptPoint);
        await wait("window.reviewCalls.includes('decide')");
        await settle();

        await page.evaluate(
          "[...document.querySelectorAll('.space-outline-item')].find(item=>item.textContent==='第一节').click();true",
        );
        await wait(
          "document.querySelector('.space-outline-item.is-active')?.textContent==='第一节'",
        );
        await wait("document.querySelector('.space-paper-wrap').scrollTop>0");
        await page.evaluate("document.querySelector('.space-outline-item').focus();true");
        await page.evaluate(
          "document.querySelector('.space-outline-item').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));true",
        );
        await wait("!document.querySelector('.space-outline-rail')");
        await page.evaluate("document.querySelector('.space-paper-wrap').scrollTop=0;true");
        await page.evaluate("document.querySelector('.space-outline-toggle').click();true");
        await wait("!!document.querySelector('.space-outline-rail')");
        current = await settledLayout();
        assert.equal(current.docked, true);
        assertGeometry(current);

        // The dock/overlay choice follows the real available width at every
        // intermediate size, including widths where the rail already overflows.
        for (const width of [1420, 1400, 1380, 1360, 1340, 1200, 1440]) {
          await page.setViewport(width, 900);
          current = await settledLayout();
          assertGeometry(current);
        }

        await page.evaluate("document.querySelector('.space-workbench-collapse').click();true");
        await wait(
          "!document.querySelector('.space-workbench-shell').classList.contains('is-collapsed')",
        );
        current = await settledLayout();
        assert.equal(current.docked, false);
        assertGeometry(current);
        await page.evaluate("document.querySelector('.space-workbench-collapse').click();true");
        await wait(
          "document.querySelector('.space-workbench-shell').classList.contains('is-collapsed')",
        );
        current = await settledLayout();
        assert.equal(current.docked, true);
        assertGeometry(current);

        await page.evaluate(
          'document.querySelector(\'.space-zoom-tools [aria-label="Zoom in"]\').click();true',
        );
        await wait("getComputedStyle(document.querySelector('.space-doc-stage')).zoom==='1.1'");
        current = await settledLayout();
        assert.equal(current.docked, false);
        assertGeometry(current);
        await page.evaluate(
          'document.querySelector(\'.space-zoom-tools [aria-label="Zoom out"]\').click();true',
        );
        await wait("getComputedStyle(document.querySelector('.space-doc-stage')).zoom==='1'");
        current = await settledLayout();
        assert.equal(current.docked, true);
        assertGeometry(current);
      },
      '',
      suggestions,
      false,
    );
  },
);
test('the outline stays inside a narrow sidebar at every zoom', writingOptions, async () => {
  const suggestions = [
    {
      id: 'suggestion-1',
      status: 'pending',
      baseVersion: 0,
      from: 2,
      to: 4,
      expected: '总览',
      replacement: '概览',
      order: 1,
      createdAt: '2026-12-24T10:00:00.000Z',
    },
  ];
  await withBrowserPage(
    surfaceEntry('sidebar')
      .replace(
        'window.probeDoc = documentState;',
        "documentState.content='# 总览\\n\\n第一段\\n\\n## 第一节\\n\\n内容';window.probeDoc=documentState;",
      )
      .replace('      suggestions: [],', `      suggestions: ${JSON.stringify(suggestions)},`),
    async (page) => {
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      const settle = () =>
        page.evaluate(
          'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))',
        );
      const measure = async () =>
        JSON.parse(
          String(
            await page.evaluate(`JSON.stringify((()=>{
                const wrap=document.querySelector('.space-paper-wrap');
                const stage=document.querySelector('.space-doc-stage');
                const outline=document.querySelector('.space-outline-rail');
                const footer=document.querySelector('.space-doc-status');
                const toolbar=document.querySelector('.space-format-bar');
                const wrapRect=wrap.getBoundingClientRect();
                const outlineRect=outline.getBoundingClientRect();
                const footerRect=footer.getBoundingClientRect();
                return {
                  zoom:parseFloat(getComputedStyle(stage).zoom)||1,
                  docked:stage.classList.contains('is-outline-docked'),
                  wrap:{left:wrapRect.left,right:wrapRect.right,top:wrapRect.top,bottom:wrapRect.bottom,width:wrapRect.width},
                  footer:{top:footerRect.top},
                  toolbar:toolbar?{bottom:toolbar.getBoundingClientRect().bottom}:null,
                  outline:{left:outlineRect.left,right:outlineRect.right,top:outlineRect.top,bottom:outlineRect.bottom,width:outlineRect.width,height:outlineRect.height,position:getComputedStyle(outline).position},
                };
              })())`),
          ),
        );
      const assertInside = (current: Awaited<ReturnType<typeof measure>>) => {
        assert.equal(current.docked, false);
        assert.equal(current.outline.position, 'fixed');
        assert.ok(current.outline.left >= current.wrap.left - 0.5, JSON.stringify(current));
        assert.ok(current.outline.right <= current.wrap.right + 0.5, JSON.stringify(current));
        assert.ok(current.outline.top >= current.wrap.top - 0.5, JSON.stringify(current));
        if (current.toolbar)
          assert.ok(current.outline.top >= current.toolbar.bottom - 0.5, JSON.stringify(current));
        assert.ok(current.outline.bottom <= current.footer.top + 0.5, JSON.stringify(current));
        assert.ok(
          current.outline.width <= Math.min(300, current.wrap.width - 32) + 1,
          JSON.stringify(current),
        );
      };
      const point = async (selector: string) =>
        JSON.parse(
          String(
            await page.evaluate(`JSON.stringify((()=>{
                const element=document.querySelector(${JSON.stringify(selector)});
                const rect=element.getBoundingClientRect();
                const x=rect.left+rect.width/2;
                const y=rect.top+rect.height/2;
                return {x,y,ok:element.contains(document.elementFromPoint(x,y))};
              })())`),
          ),
        ) as { x: number; y: number; ok: boolean };
      const hit = async (selector: string) => {
        const target = await point(selector);
        assert.equal(target.ok, true, selector);
        return target;
      };
      const zoom = async (value: string, clicks: number, label: string) => {
        for (let click = 0; click < clicks; click += 1)
          await page.evaluate(
            `document.querySelector('.space-zoom-tools [aria-label="${label}"]').click();true`,
          );
        await wait(
          `getComputedStyle(document.querySelector('.space-doc-stage')).zoom==='${value}'`,
        );
        await settle();
      };
      const pointerRoundTrip = async () => {
        const close = await hit('.space-outline-close');
        await page.moveMouse(close.x, close.y);
        await page.click(close);
        await wait("!document.querySelector('.space-outline-rail')");
        assert.equal(
          await page.evaluate(
            "document.activeElement===document.querySelector('.space-outline-toggle')",
          ),
          true,
        );
        const toggle = await hit('.space-outline-toggle');
        await page.moveMouse(toggle.x, toggle.y);
        await page.click(toggle);
        await wait("!!document.querySelector('.space-outline-rail')");
        await settle();
        const item = await hit('.space-outline-item:last-child');
        await page.moveMouse(item.x, item.y);
        await page.click(item);
        await wait(
          "document.querySelector('.space-outline-item.is-active')?.textContent==='第一节'",
        );
        await wait("document.querySelector('.space-paper-wrap').scrollTop>0");
        await page.pressKey('Escape', 'Escape', 27);
        await wait("!document.querySelector('.space-outline-rail')");
        assert.equal(
          await page.evaluate(
            "document.activeElement===document.querySelector('.space-outline-toggle')",
          ),
          true,
        );
      };

      await page.setViewport(320, 800);
      await wait("!!document.querySelector('.space-mode-switch')");
      await wait("!!document.querySelector('.space-comment-rail .space-annotation-balloon')");
      for (const width of [320, 390]) {
        await page.setViewport(width, 800);
        await settle();
        await page.evaluate("document.querySelector('.space-outline-toggle').click();true");
        await wait("!!document.querySelector('.space-outline-rail')");
        await settle();
        let current = await measure();
        assert.equal(current.zoom, 1);
        assertInside(current);
        await zoom('0.8', 2, 'Zoom out');
        current = await measure();
        assert.equal(current.zoom, 0.8);
        assertInside(current);
        await zoom('1', 2, 'Zoom in');
        current = await measure();
        assert.equal(current.zoom, 1);
        assertInside(current);
        await zoom('1.4', 4, 'Zoom in');
        current = await measure();
        assert.equal(current.zoom, 1.4);
        assertInside(current);
        await pointerRoundTrip();
        if (width === 390) {
          await page.evaluate(
            "(()=>{const wrap=document.querySelector('.space-paper-wrap');wrap.scrollTop=0;wrap.scrollLeft=0;return true})()",
          );
          await settle();
          const heading = JSON.parse(
            String(
              await page.evaluate(`JSON.stringify((()=>{
                  const heading=document.querySelector('.space-markdown-review-content h1');
                  const range=document.createRange();
                  range.selectNodeContents(heading);
                  const rect=range.getBoundingClientRect();
                  return {x:rect.left+rect.width/2,y:rect.top+rect.height/2};
                })())`),
            ),
          ) as { x: number; y: number };
          await page.moveMouse(heading.x, heading.y);
          await wait("!!document.querySelector('.space-annotation-balloon.is-hover-preview')");
          const accept = await point(
            '.space-annotation-balloon.is-hover-preview .space-annotation-action.is-accept',
          );
          await page.moveMouse(accept.x, accept.y);
          await wait(
            "getComputedStyle(document.querySelector('.space-annotation-balloon.is-hover-preview .space-annotation-action.is-accept')).pointerEvents==='auto'",
          );
          assert.equal(
            (
              await point(
                '.space-annotation-balloon.is-hover-preview .space-annotation-action.is-accept',
              )
            ).ok,
            true,
          );
          await page.click(accept);
          await wait("window.reviewCalls.includes('decide')");
          await settle();
        }
        await zoom('1', 4, 'Zoom out');
      }
    },
  );
});
test(
  'the floating outline stays inside the expanded-sidebar viewport at every zoom',
  writingOptions,
  async () => {
    const suggestions = [
      {
        id: 'suggestion-1',
        status: 'pending',
        baseVersion: 0,
        from: 0,
        to: 0,
        expected: '',
        replacement: '建议',
        order: 1,
        createdAt: '2026-12-24T10:00:00.000Z',
      },
    ];
    await writingPage(
      '# 总览\n\n第一段\n\n## 第一节\n\n内容',
      async (page) => {
        const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
        const settle = () =>
          page.evaluate(
            'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))',
          );
        const measure = async () =>
          JSON.parse(
            String(
              await page.evaluate(`JSON.stringify((()=>{
                const wrap=document.querySelector('.space-paper-wrap');
                const stage=document.querySelector('.space-doc-stage');
                const outline=document.querySelector('.space-outline-rail');
                const footer=document.querySelector('.space-doc-status');
                const toolbar=document.querySelector('.space-format-bar');
                const wrapRect=wrap.getBoundingClientRect();
                const outlineRect=outline.getBoundingClientRect();
                const footerRect=footer.getBoundingClientRect();
                return {
                  zoom:parseFloat(getComputedStyle(stage).zoom)||1,
                  docked:stage.classList.contains('is-outline-docked'),
                  wrap:{left:wrapRect.left,right:wrapRect.right,top:wrapRect.top,bottom:wrapRect.bottom},
                  footer:{top:footerRect.top},
                  toolbar:toolbar?{bottom:toolbar.getBoundingClientRect().bottom}:null,
                  outline:{left:outlineRect.left,right:outlineRect.right,top:outlineRect.top,bottom:outlineRect.bottom,width:outlineRect.width,height:outlineRect.height,position:getComputedStyle(outline).position},
                };
              })())`),
            ),
          );
        const assertInside = (current: Awaited<ReturnType<typeof measure>>) => {
          assert.ok(current.outline.left >= current.wrap.left - 0.5, JSON.stringify(current));
          assert.ok(current.outline.right <= current.wrap.right + 0.5, JSON.stringify(current));
          assert.ok(current.outline.top >= current.wrap.top - 0.5, JSON.stringify(current));
          if (current.toolbar)
            assert.ok(current.outline.top >= current.toolbar.bottom - 0.5, JSON.stringify(current));
          assert.ok(current.outline.bottom <= current.footer.top + 0.5, JSON.stringify(current));
          assert.ok(
            current.outline.width <= Math.min(300, current.wrap.right - current.wrap.left - 32) + 1,
            JSON.stringify(current),
          );
        };
        const zoomTo = async (value: string, clicks: number, label: string) => {
          for (let click = 0; click < clicks; click += 1)
            await page.evaluate(
              `document.querySelector('.space-zoom-tools [aria-label="${label}"]').click();true`,
            );
          await wait(
            `getComputedStyle(document.querySelector('.space-doc-stage')).zoom==='${value}'`,
          );
          await settle();
          return measure();
        };
        const point = async (selector: string) =>
          JSON.parse(
            String(
              await page.evaluate(`JSON.stringify((()=>{
                const element=document.querySelector(${JSON.stringify(selector)});
                const rect=element.getBoundingClientRect();
                const x=rect.left+rect.width/2;
                const y=rect.top+rect.height/2;
                return {x,y,ok:element.contains(document.elementFromPoint(x,y))};
              })())`),
            ),
          ) as { x: number; y: number; ok: boolean };
        const hit = async (selector: string) => {
          const target = await point(selector);
          assert.equal(target.ok, true, selector);
          return target;
        };

        await wait("!!document.querySelector('.space-comment-rail .space-annotation-balloon')");
        await page.evaluate("document.querySelector('.space-workbench-collapse').click();true");
        await wait(
          "!document.querySelector('.space-workbench-shell').classList.contains('is-collapsed')",
        );
        await page.evaluate("document.querySelector('.space-outline-toggle').click();true");
        await wait("!!document.querySelector('.space-outline-rail')");
        await settle();
        let current = await measure();
        assert.equal(current.zoom, 1);
        assert.equal(current.docked, false);
        assertInside(current);

        // The suggestion action stays reachable while the outline is floating.
        const acceptPoint = await point('.space-annotation-action.is-accept');
        await page.moveMouse(acceptPoint.x, acceptPoint.y);
        await wait(
          "getComputedStyle(document.querySelector('.space-annotation-action.is-accept')).pointerEvents==='auto'",
        );
        assert.equal((await point('.space-annotation-action.is-accept')).ok, true);
        await page.click(acceptPoint);
        await wait("window.reviewCalls.includes('decide')");
        await settle();

        current = await zoomTo('0.8', 2, 'Zoom out');
        assert.equal(current.docked, true);
        assertInside(current);
        current = await zoomTo('1', 2, 'Zoom in');
        assert.equal(current.docked, false);
        assertInside(current);
        current = await zoomTo('1.4', 4, 'Zoom in');
        assert.equal(current.docked, false);
        assertInside(current);

        // Real pointer targets and keyboard return still work at the
        // narrowest overlay state.
        const close = await hit('.space-outline-close');
        await page.moveMouse(close.x, close.y);
        await page.click(close);
        await wait("!document.querySelector('.space-outline-rail')");
        assert.equal(
          await page.evaluate(
            "document.activeElement===document.querySelector('.space-outline-toggle')",
          ),
          true,
        );

        const toggle = await hit('.space-outline-toggle');
        await page.moveMouse(toggle.x, toggle.y);
        await page.click(toggle);
        await wait("!!document.querySelector('.space-outline-rail')");
        await settle();
        const item = await hit('.space-outline-item');
        await page.moveMouse(item.x, item.y);
        await page.click(item);
        await wait(
          "document.querySelector('.space-outline-item.is-active')?.textContent==='第一节'",
        );
        await wait("document.querySelector('.space-paper-wrap').scrollTop>0");
        await page.pressKey('Escape', 'Escape', 27);
        await wait("!document.querySelector('.space-outline-rail')");
        assert.equal(
          await page.evaluate(
            "document.activeElement===document.querySelector('.space-outline-toggle')",
          ),
          true,
        );
      },
      '',
      suggestions,
      false,
    );
  },
);
test(
  'the outline stays reachable while editing and the toolbar is not covered',
  writingOptions,
  async () => {
    await writingPage('# 标题\n\n正文\n\n## 第二节\n\n内容', async (page) => {
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      const settle = () =>
        page.evaluate(
          'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))',
        );
      const layout = async () =>
        JSON.parse(
          String(
            await page.evaluate(`JSON.stringify((()=>{
            const wrap=document.querySelector('.space-paper-wrap');
            const stage=document.querySelector('.space-doc-stage');
            const outline=document.querySelector('.space-outline-rail');
            const paper=document.querySelector('.space-paper');
            const zoom=parseFloat(getComputedStyle(stage).zoom)||1;
            const wrapStyle=getComputedStyle(wrap);
            const available=wrap.clientWidth-parseFloat(wrapStyle.paddingLeft)-parseFloat(wrapStyle.paddingRight);
            const stageStyle=getComputedStyle(stage);
            const outlineWidth=parseFloat(stageStyle.getPropertyValue('--outline-dock-width'))||180;
            const gap=parseFloat(stageStyle.getPropertyValue('--outline-dock-gap'))||12;
            const paperWidth=paper.getBoundingClientRect().width/zoom;
            const required=(outlineWidth+gap+paperWidth)*zoom;
            const outlineRect=outline.getBoundingClientRect();
            const paperRect=paper.getBoundingClientRect();
            const wrapRect=wrap.getBoundingClientRect();
            const footer=document.querySelector('.space-doc-status').getBoundingClientRect();
            const toolbar=document.querySelector('.space-format-bar');
            return {
              docked:stage.classList.contains('is-outline-docked'),
              expected:required<=available+1,
              outline:{left:outlineRect.left,right:outlineRect.right,top:outlineRect.top,bottom:outlineRect.bottom,width:outlineRect.width,position:getComputedStyle(outline).position},
              paper:{left:paperRect.left,right:paperRect.right},
              wrap:{left:wrapRect.left,right:wrapRect.right,top:wrapRect.top,width:wrapRect.width},
              footer:{top:footer.top},
              scrollWidth:wrap.scrollWidth,
              clientWidth:wrap.clientWidth,
              zoom,
              toolbar:toolbar?{top:toolbar.getBoundingClientRect().top,bottom:toolbar.getBoundingClientRect().bottom}:null,
            };
          })())`),
          ),
        );
      const settledLayout = async () => {
        await settle();
        await until(async () => {
          const current = await layout();
          return current.docked === current.expected;
        }, 'outline placement settles');
        return layout();
      };
      const assertGeometry = (current: Awaited<ReturnType<typeof layout>>) => {
        assert.ok(current.outline.left >= current.wrap.left - 0.5, JSON.stringify(current));
        assert.ok(current.outline.right <= current.wrap.right + 0.5, JSON.stringify(current));
        assert.ok(
          current.outline.top >= (current.toolbar?.bottom ?? current.wrap.top) - 0.5,
          JSON.stringify(current),
        );
        assert.ok(current.outline.bottom <= current.footer.top + 0.5, JSON.stringify(current));
        assert.ok(
          current.outline.width <= Math.min(300, current.wrap.width - 32) + 1,
          JSON.stringify(current),
        );
        if (current.docked) {
          assert.ok(current.outline.right <= current.paper.left + 0.5, JSON.stringify(current));
          assert.ok(current.scrollWidth <= current.clientWidth + 1, JSON.stringify(current));
        } else {
          assert.equal(current.outline.position, 'fixed', JSON.stringify(current));
        }
      };
      const toolbarReachable = () =>
        page.evaluate(`(()=>{
        const toolbar=document.querySelector('.space-format-bar');
        const rect=toolbar.getBoundingClientRect();
        const hit=document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2);
        return Boolean(hit)&&toolbar.contains(hit);
      })()`);

      await page.evaluate("document.querySelector('.space-outline-toggle').click();true");
      await wait("!!document.querySelector('.space-outline-rail')");
      let current = await settledLayout();
      assert.equal(current.docked, true);
      assertGeometry(current);
      assert.equal(await toolbarReachable(), true);

      await page.evaluate("document.querySelector('.space-save-trigger').click();true");
      await wait("!!document.querySelector('.space-save-popover .space-draft-safety')");
      assert.equal(
        await page.evaluate(`(()=>{
        const popover=document.querySelector('.space-save-popover');
        const rect=popover.getBoundingClientRect();
        return popover.contains(document.elementFromPoint(rect.left+rect.width/2,rect.top+rect.height/2));
      })()`),
        true,
      );
      await page.evaluate(
        "document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));true",
      );
      await wait("!document.querySelector('.space-save-popover')");

      await page.evaluate(
        '(()=>{for(let i=0;i<4;i+=1)document.querySelector(\'.space-zoom-tools [aria-label="Zoom in"]\').click();return true})()',
      );
      await wait("getComputedStyle(document.querySelector('.space-doc-stage')).zoom==='1.4'");
      current = await settledLayout();
      assert.equal(current.docked, false);
      assertGeometry(current);
      assert.ok(current.toolbar, JSON.stringify(current));
      assert.ok(current.outline.top >= current.toolbar.bottom - 0.5, JSON.stringify(current));
      assert.equal(await toolbarReachable(), true);

      await page.evaluate(
        "[...document.querySelectorAll('.space-outline-item')].find(item=>item.textContent==='第二节').click();true",
      );
      await wait("document.querySelector('.space-outline-item.is-active')?.textContent==='第二节'");
      await wait("document.querySelector('.space-paper-wrap').scrollTop>0");
      await page.evaluate("document.querySelector('.space-outline-item').focus();true");
      await page.evaluate(
        "document.querySelector('.space-outline-item').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));true",
      );
      await wait("!document.querySelector('.space-outline-rail')");

      await page.evaluate(
        '(()=>{for(let i=0;i<4;i+=1)document.querySelector(\'.space-zoom-tools [aria-label="Zoom out"]\').click();return true})()',
      );
      await wait("getComputedStyle(document.querySelector('.space-doc-stage')).zoom==='1'");
      await page.evaluate("document.querySelector('.space-paper-wrap').scrollTop=0;true");
      await page.evaluate("document.querySelector('.space-outline-toggle').click();true");
      await wait("!!document.querySelector('.space-outline-rail')");
      current = await settledLayout();
      assert.equal(current.docked, true);
      assertGeometry(current);

      await page.evaluate("document.querySelector('.space-mode-switch').click();true");
      await wait("!!document.querySelector('.space-markdown-review')");
      current = await settledLayout();
      assert.equal(current.docked, true);
      assertGeometry(current);

      await page.evaluate("document.querySelector('.space-mode-switch').click();true");
      await wait("!!document.querySelector('.space-format-bar')");
      current = await settledLayout();
      assert.equal(current.docked, true);
      assertGeometry(current);
      assert.equal(await toolbarReachable(), true);
    });
  },
);
test(
  'review outline follows pending heading suggestions that change the rendered order',
  writingOptions,
  async () => {
    const filler = Array.from(
      { length: 28 },
      (_, index) => `第 ${index + 1} 段用于留出足够滚动空间，避免标题一开始就在视口内。`,
    ).join('\n\n');
    const tailFiller = Array.from(
      { length: 24 },
      (_, index) =>
        `结尾第 ${index + 1} 段继续保持足够长的正文高度，使选中章节能够滚动到阅读边缘。`,
    ).join('\n\n');
    const source = `# 总览\n\n${filler}\n\n## 第一节\n\n第一节内容\n\n## 第二节\n\n第二节内容\n\n${tailFiller}`;
    const insertAt = source.indexOf('## 第一节');
    const suggestions = [
      {
        id: 'pending-heading',
        status: 'pending',
        baseVersion: 0,
        from: insertAt,
        to: insertAt,
        expected: '',
        replacement: '## 建议新增标题\n\n',
        order: 1,
        createdAt: '2026-12-24T10:00:00.000Z',
      },
    ];
    await writingPage(
      source,
      async (page) => {
        const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
        await wait("!!document.querySelector('.space-markdown-review-content')");
        await wait("document.querySelectorAll('.space-outline-toggle').length===1");
        await page.evaluate("document.querySelector('.space-outline-toggle').click();true");
        await wait("document.querySelectorAll('.space-outline-item').length===4");
        assert.deepEqual(
          JSON.parse(
            String(
              await page.evaluate(
                "JSON.stringify(Array.from(document.querySelectorAll('.space-outline-item'), item => item.textContent))",
              ),
            ),
          ),
          ['总览', '建议新增标题', '第一节', '第二节'],
        );
        await page.evaluate(
          "[...document.querySelectorAll('.space-outline-item')].find(item=>item.textContent==='第一节').click();true",
        );
        await wait(
          "document.querySelector('.space-outline-item.is-active')?.textContent==='第一节'",
        );
        const offsetExpression =
          "(() => { const target=[...document.querySelectorAll('.space-markdown-review-content h2')].find(node=>node.textContent.trim()==='第一节'); const wrap=document.querySelector('.space-paper-wrap'); return Math.round(target.getBoundingClientRect().top-wrap.getBoundingClientRect().top); })()";
        await until(async () => {
          const offset = Number(await page.evaluate(offsetExpression));
          return offset > 40 && offset < 260;
        }, 'clicked heading near the reading edge');
        const offset = Number(await page.evaluate(offsetExpression));
        assert.ok(
          offset > 40 && offset < 260,
          `expected the clicked heading near the reading edge, got ${offset}px`,
        );
      },
      '',
      suggestions,
      false,
    );
  },
);
test(
  'a pasted clipboard image is saved locally, inserted once, and deleted from its only action',
  writingOptions,
  async () => {
    await writingPage('# 文档\n\n正文', async (page) => {
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      await page.evaluate(
        `(() => {
          el.focus();
          const bytes=Uint8Array.from(atob(window.pngBase64),char=>char.charCodeAt(0));
          const file=new File([bytes],'shot.png',{type:'image/png'});
          const data=new DataTransfer();
          data.items.add(file);
          el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
        })();true`,
      );
      await wait("document.querySelectorAll('.space-asset-image').length===1");
      assert.equal(
        await page.evaluate("window.imageCalls.map(call=>call.method).join(',')"),
        'saveImageAsset',
      );
      assert.equal(
        await page.evaluate(
          "document.querySelector('.space-asset-image img').getAttribute('src').startsWith('blob:')",
        ),
        true,
      );
      await wait("window.writes.length>0 && window.probeDoc.content.includes('](assets/')");
      assert.equal(
        await page.evaluate(
          "document.querySelectorAll('.space-asset-image button').length===1 && document.querySelector('.space-asset-image button').textContent==='Delete'",
        ),
        true,
      );
      const rect = JSON.parse(
        String(
          await page.evaluate(
            "JSON.stringify(document.querySelector('.space-asset-image img').getBoundingClientRect())",
          ),
        ),
      ) as { left: number; top: number; width: number; height: number };
      await page.click({
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
      });
      await wait("!!document.querySelector('.space-asset-image.is-selected')");
      await page.evaluate("document.querySelector('.space-asset-image-delete').click();true");
      await wait("document.querySelectorAll('.space-asset-image').length===0");
      await wait("window.writes.length>1 && !window.probeDoc.content.includes('](assets/')");
    });
  },
);
test('a malformed image file reports failure and inserts no asset', writingOptions, async () => {
  await writingPage('# 文档\n\n正文', async (page) => {
    const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
    await page.evaluate(
      `(() => {
          pick('p',2);
          const bytes=new Uint8Array([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a,0,0,0]);
          const file=new File([bytes],'broken.png',{type:'image/png'});
          const data=new DataTransfer();data.items.add(file);
          el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
        })();true`,
    );
    await wait("!!document.querySelector('.space-paste-notice.is-error')");
    assert.match(
      String(
        await page.evaluate("document.querySelector('.space-paste-notice.is-error').textContent"),
      ),
      /image data is invalid/i,
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    assert.equal(
      await page.evaluate(
        "document.querySelectorAll('.space-asset-image').length===0 && window.imageCalls.length===0 && window.probeDoc.content==='# 文档\\n\\n正文'",
      ),
      true,
    );
  });
});
test(
  'remote image HTML falls back to alt text with a notice and never fetches',
  writingOptions,
  async () => {
    await writingPage('# 文档\n\n正文', async (page) => {
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      await page.evaluate(
        `(() => {
          el.focus();
          const data=new DataTransfer();
          data.setData('text/html','<img src="https://images.example.test/flow.png" alt="流程">');
          el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
        })();true`,
      );
      await wait(
        "window.probeDoc.content.includes('流程') && !!document.querySelector('.space-paste-notice.is-error')",
      );
      assert.equal(
        await page.evaluate(
          "document.querySelectorAll('.space-asset-image').length===0 && window.imageCalls.length===0 && !window.probeDoc.content.includes('images.example.test') && !window.probeDoc.content.includes('](assets/')",
        ),
        true,
      );
      assert.match(
        String(
          await page.evaluate("document.querySelector('.space-paste-notice.is-error').textContent"),
        ),
        /not downloaded automatically/i,
      );
    });
  },
);
test(
  'rich HTML keeps surrounding text and image alt text without fetching inline images',
  writingOptions,
  async () => {
    await writingPage('# 文档\n\n正文', async (page) => {
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      await page.evaluate(
        `(() => {
          el.focus();
          const data=new DataTransfer();
          data.setData('text/html','<p>前文 <img src="https://images.example.test/inline.png" alt="内嵌"> 后文</p>');
          data.setData('text/plain','前文  后文');
          el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
        })();true`,
      );
      await wait(
        "window.probeDoc.content.includes('前文') && window.probeDoc.content.includes('内嵌') && window.probeDoc.content.includes('后文') && !!document.querySelector('.space-paste-notice.is-error')",
      );
      const saved = String(await page.evaluate('window.probeDoc.content'));
      assert.ok(saved.indexOf('前文') < saved.indexOf('内嵌'));
      assert.ok(saved.indexOf('内嵌') < saved.indexOf('后文'));
      assert.equal(saved.includes('images.example.test'), false);
      assert.equal(saved.includes('](assets/'), false);
      assert.equal(
        await page.evaluate(
          "document.querySelectorAll('.space-asset-image').length===0 && window.imageCalls.length===0",
        ),
        true,
      );
    });
  },
);
test(
  'mixed rich HTML and image-file clipboard keeps surrounding formatted text and imports the file once',
  writingOptions,
  async () => {
    await writingPage('# 文档\n\n正文', async (page) => {
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      await page.evaluate(
        `(() => {
          pick('p',2);
          const bytes=Uint8Array.from(atob(window.pngBase64),char=>char.charCodeAt(0));
          const file=new File([bytes],'inline.png',{type:'image/png'});
          const data=new DataTransfer();
          data.items.add(file);
          data.setData('text/html','<p><strong>前文</strong> <img src="https://images.example.test/inline.png" alt="图"> <em>后文</em></p>');
          data.setData('text/plain','前文  后文');
          el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
        })();true`,
      );
      await wait("document.querySelectorAll('.space-asset-image').length===1");
      await wait(
        "window.probeDoc.content.includes('](assets/') && window.probeDoc.content.includes('前文') && window.probeDoc.content.includes('后文')",
      );
      const saved = String(await page.evaluate('window.probeDoc.content'));
      assert.ok(saved.indexOf('前文') < saved.indexOf('](assets/'));
      assert.ok(saved.indexOf('](assets/') < saved.indexOf('后文'));
      assert.match(saved, /\*\*前文\*\*/);
      assert.match(saved, /\*后文\*/);
      assert.equal(saved.includes('images.example.test'), false);
      assert.equal(
        await page.evaluate(
          "window.imageCalls.length===1 && window.imageCalls[0].method==='saveImageAsset'",
        ),
        true,
      );
    });
  },
);
test(
  'select-all mixed rich HTML image paste replaces boundary blocks instead of shrinking the range',
  writingOptions,
  async () => {
    await writingPage('---\n\n正文\n\n---', async (page) => {
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      assert.equal(await page.evaluate("el.querySelectorAll(':scope > hr').length"), 2);
      await page.evaluate(
        `(() => {
          const mac = /Mac|iP(hone|[oa]d)/.test(navigator.platform);
          el.focus();
          el.dispatchEvent(new KeyboardEvent('keydown', {
            key: 'a', code: 'KeyA', keyCode: 65, metaKey: mac, ctrlKey: !mac,
            bubbles: true, cancelable: true,
          }));
          return true;
        })()`,
      );
      await wait("getSelection().toString().includes('正文')");
      await page.evaluate(
        `(() => {
          const bytes=Uint8Array.from(atob(window.pngBase64),char=>char.charCodeAt(0));
          const data=new DataTransfer();
          data.items.add(new File([bytes],'inline.png',{type:'image/png'}));
          data.setData('text/html','<p><strong>替换</strong> <img src="https://images.example.test/inline.png" alt="图"> 完成</p>');
          data.setData('text/plain','替换  完成');
          el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
        })();true`,
      );
      await wait("document.querySelectorAll('.space-asset-image').length===1");
      await wait(
        "window.probeDoc.content.includes('](assets/') && window.probeDoc.content.includes('替换')",
      );
      const saved = String(await page.evaluate('window.probeDoc.content'));
      assert.equal(saved.includes('---'), false, saved);
      assert.equal(saved.includes('正文'), false, saved);
      assert.ok(saved.includes('替换') && saved.includes('完成'), saved);
      assert.equal(await page.evaluate("el.querySelectorAll(':scope > hr').length"), 0, saved);
      await page.evaluate("tool('Undo');true");
      assert.equal(await page.evaluate("el.querySelectorAll(':scope > hr').length"), 2, saved);
      assert.equal(await page.evaluate("el.textContent.includes('正文')"), true);
    });
  },
);
test(
  'node-selected boundary block is replaced by mixed rich HTML image paste',
  writingOptions,
  async () => {
    await writingPage('前言\n\n---\n\n后文', async (page) => {
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      const rect = JSON.parse(
        String(
          await page.evaluate(
            "JSON.stringify(el.querySelector(':scope > hr').getBoundingClientRect())",
          ),
        ),
      ) as { left: number; top: number; width: number; height: number };
      await page.click({
        x: Math.round(rect.left + rect.width / 2),
        y: Math.round(rect.top + rect.height / 2),
      });
      await wait("!!document.querySelector('.ProseMirror-selectednode')");
      await page.evaluate(
        `(() => {
          const bytes=Uint8Array.from(atob(window.pngBase64),char=>char.charCodeAt(0));
          const data=new DataTransfer();
          data.items.add(new File([bytes],'inline.png',{type:'image/png'}));
          data.setData('text/html','<p><strong>替换</strong> <img src="https://images.example.test/inline.png" alt="图"> 完成</p>');
          data.setData('text/plain','替换  完成');
          el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
        })();true`,
      );
      await wait("document.querySelectorAll('.space-asset-image').length===1");
      await wait(
        "window.probeDoc.content.includes('](assets/') && window.probeDoc.content.includes('替换')",
      );
      const saved = String(await page.evaluate('window.probeDoc.content'));
      assert.equal(saved.includes('---'), false, saved);
      assert.ok(saved.includes('前言') && saved.includes('后文'), saved);
      assert.equal(await page.evaluate("el.querySelectorAll(':scope > hr').length"), 0);
      await page.evaluate("tool('Undo');true");
      assert.equal(await page.evaluate("el.querySelectorAll(':scope > hr').length"), 1);
      assert.equal(
        await page.evaluate("el.textContent.includes('前言') && el.textContent.includes('后文')"),
        true,
      );
    });
  },
);
test(
  'a pending image paste maps to its original caret while the user keeps editing elsewhere',
  writingOptions,
  async () => {
    await writingPage('# 文档\n\n正文', async (page) => {
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      await page.evaluate(
        `(() => {
          pick('p',2);
          window.holdImage=true;
          const bytes=Uint8Array.from(atob(window.pngBase64),char=>char.charCodeAt(0));
          const file=new File([bytes],'shot.png',{type:'image/png'});
          const data=new DataTransfer();data.items.add(file);
          el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
        })();true`,
      );
      await wait('window.imageCalls.length===1');
      await page.evaluate("document.execCommand('insertText',false,'后输入');true");
      const headingRect = JSON.parse(
        String(
          await page.evaluate(
            "JSON.stringify(document.querySelector('.ProseMirror h1').getBoundingClientRect())",
          ),
        ),
      ) as { left: number; top: number; width: number; height: number };
      await page.click({
        x: Math.round(headingRect.left + headingRect.width / 2),
        y: Math.round(headingRect.top + headingRect.height / 2),
      });
      await new Promise((resolve) => setTimeout(resolve, 120));
      await page.evaluate('window.releaseImage();true');
      await wait("document.querySelectorAll('.space-asset-image').length===1");
      await wait(
        "window.probeDoc.content.includes('](assets/') && window.probeDoc.content.includes('后输入')",
      );
      const saved = String(await page.evaluate('window.probeDoc.content'));
      assert.ok(saved.indexOf('正文') < saved.indexOf('](assets/'));
      assert.ok(saved.indexOf('](assets/') < saved.indexOf('后输入'));
      const selectionInfo = String(
        await page.evaluate(
          "JSON.stringify({tag:getSelection().anchorNode?.nodeName,parent:getSelection().anchorNode?.parentElement?.tagName,text:getSelection().anchorNode?.textContent?.slice(0,20),asset:!!getSelection().anchorNode?.parentElement?.closest('.space-asset-image')})",
        ),
      );
      assert.equal(
        await page.evaluate(
          "!getSelection().anchorNode?.parentElement?.closest('.space-asset-image') && (getSelection().anchorNode?.textContent?.includes('文档') ?? false)",
        ),
        true,
        selectionInfo,
      );
    });
  },
);
test(
  'two concurrent image pastes keep submission order when the later request finishes first',
  writingOptions,
  async () => {
    await writingPage('# 文档\n\n正文', async (page) => {
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      await page.evaluate(
        `(() => {
          pick('p',2);
          window.holdImage=true;
          const bytes=Uint8Array.from(atob(window.pngBase64),char=>char.charCodeAt(0));
          for (const name of ['first.png','second.png']) {
            const data=new DataTransfer();
            data.items.add(new File([bytes],name,{type:'image/png'}));
            el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
          }
        })();true`,
      );
      await wait('window.pendingImageSaves?.length===2 && !!window.releaseImage');
      // Resolve second.png first to exercise out-of-order upload completion.
      await page.evaluate('window.releaseImageAt(1);true');
      await wait("document.querySelectorAll('.space-asset-image').length===1");
      await page.evaluate('window.releaseImage();true');
      await wait("document.querySelectorAll('.space-asset-image').length===2");
      const orderExpression = `(() => {
        const ref=(name)=>{for(const asset of window.imageAssets.values())if(asset.name===name)return asset.ref;return null;};
        const first=ref('first.png'),second=ref('second.png'),content=window.probeDoc.content;
        return JSON.stringify({first,second,firstAt:first?content.indexOf(first):-1,secondAt:second?content.indexOf(second):-1});
      })()`;
      await until(async () => {
        const order = JSON.parse(String(await page.evaluate(orderExpression))) as {
          firstAt: number;
          secondAt: number;
        };
        return order.firstAt >= 0 && order.secondAt >= 0;
      }, 'both concurrent images were saved');
      const order = JSON.parse(String(await page.evaluate(orderExpression))) as {
        first: string;
        second: string;
        firstAt: number;
        secondAt: number;
      };
      assert.ok(order.firstAt < order.secondAt, `${order.first} should precede ${order.second}`);
    });
  },
);
test(
  'a pending image keeps dirty protection after typing is undone before a remote revision',
  writingOptions,
  async () => {
    await writingPage('# 文档\n\n正文', async (page) => {
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      await page.evaluate(
        `(() => {
          pick('p',2);
          window.holdImage=true;
          const bytes=Uint8Array.from(atob(window.pngBase64),char=>char.charCodeAt(0));
          const file=new File([bytes],'shot.png',{type:'image/png'});
          const data=new DataTransfer();data.items.add(file);
          el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
        })();true`,
      );
      await wait('window.imageCalls.length===1 && !!window.releaseImage');
      await page.evaluate("document.execCommand('insertText',false,'X');true");
      await wait("el.querySelector('p')?.textContent==='正文X'");
      await page.evaluate("document.execCommand('undo');true");
      await wait("el.querySelector('p')?.textContent==='正文'");
      // The debounced serializer must not clear inputPending while the image
      // task is still in flight, even though the document is back at baseline.
      await new Promise((resolve) => setTimeout(resolve, 300));
      await page.evaluate(
        "window.bump();window.pauseRemote=true;window.feed({type:'changed',documentId:'doc-1',revision:2,kinds:['content']});true",
      );
      await wait('!!window.deliver');
      await page.evaluate(
        "Object.assign(window.probeDoc,{content:'# 远端\\n\\n远端正文',revision:2,version:1});window.deliver();true",
      );
      await wait("!!document.querySelector('.space-remote-change')");
      assert.equal(
        await page.evaluate("document.querySelector('.space-asset-image')===null"),
        true,
      );
      await page.evaluate('window.releaseImage();true');
      await wait("document.querySelectorAll('.space-asset-image').length===1");
    });
  },
);
test(
  'file selection cancels when the open picker view document changes locally',
  writingOptions,
  async () => {
    await writingPage('# 文档\n\n正文', async (page) => {
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      await page.evaluate(
        "(() => { const input=document.querySelector('input[type=file]'); window.__pickerInput=input; window.__pickerOpened=false; input.click=()=>{window.__pickerOpened=true;}; tool('Insert image'); })();true",
      );
      await wait('window.__pickerOpened===true');
      await page.evaluate("pick('p',2); document.execCommand('insertText',false,'本地'); true");
      await wait(
        "window.probeDoc.content.includes('正文本地') && el.querySelector('p')?.textContent==='正文本地'",
      );
      await page.evaluate(
        `(() => {
          const bytes=Uint8Array.from(atob(window.pngBase64),char=>char.charCodeAt(0));
          const data=new DataTransfer();data.items.add(new File([bytes],'stale.png',{type:'image/png'}));
          window.__pickerInput.files=data.files;
          window.__pickerInput.dispatchEvent(new Event('change',{bubbles:true}));
        })();true`,
      );
      await wait("!!document.querySelector('.space-paste-notice.is-error')");
      assert.match(
        String(
          await page.evaluate("document.querySelector('.space-paste-notice.is-error').textContent"),
        ),
        /not inserted because the document changed/i,
      );
      assert.equal(
        await page.evaluate(
          "document.querySelectorAll('.space-asset-image').length===0 && window.imageCalls.length===0 && el.querySelector('p')?.textContent==='正文本地'",
        ),
        true,
      );
    });
  },
);
test(
  'a remote revision replaces an open picker view so late file events cannot import',
  writingOptions,
  async () => {
    await writingPage('# 文档\n\n正文', async (page) => {
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      await page.evaluate(
        "(() => { const input=document.querySelector('input[type=file]'); window.__pickerInput=input; window.__pickerOpened=false; input.click=()=>{window.__pickerOpened=true;}; tool('Insert image'); })();true",
      );
      await wait('window.__pickerOpened===true');
      await page.evaluate(
        "window.bump();window.pauseRemote=true;window.feed({type:'changed',documentId:'doc-1',revision:2,kinds:['content']});true",
      );
      await wait('!!window.deliver');
      await page.evaluate(
        "Object.assign(window.probeDoc,{content:'# 远端\\n\\n远端正文',revision:2,version:1});window.deliver();true",
      );
      await wait("document.querySelector('.ProseMirror p')?.textContent==='远端正文'");
      assert.equal(
        await page.evaluate('window.__pickerInput.isConnected===false'),
        true,
        'a remote rebase must replace the old picker view',
      );
      await page.evaluate(
        `(() => {
          const bytes=Uint8Array.from(atob(window.pngBase64),char=>char.charCodeAt(0));
          const data=new DataTransfer();data.items.add(new File([bytes],'late.png',{type:'image/png'}));
          window.__pickerInput.files=data.files;
          window.__pickerInput.dispatchEvent(new Event('change',{bubbles:true}));
        })();true`,
      );
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(
        await page.evaluate(
          "document.querySelectorAll('.space-asset-image').length===0 && window.imageCalls.length===0 && document.querySelector('.ProseMirror').textContent.includes('远端正文')",
        ),
        true,
      );
    });
  },
);
test(
  'editing a pending image selection cancels instead of deleting new text',
  writingOptions,
  async () => {
    await writingPage('# 文档\n\nAlpha Beta', async (page) => {
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      await page.evaluate(
        `(() => {
          pick('p',6,10);
          window.holdImage=true;
          const bytes=Uint8Array.from(atob(window.pngBase64),char=>char.charCodeAt(0));
          const file=new File([bytes],'shot.png',{type:'image/png'});
          const data=new DataTransfer();data.items.add(file);
          el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
        })();true`,
      );
      await wait('window.imageCalls.length===1');
      await page.evaluate(
        "document.execCommand('insertText',false,'ZZ');window.releaseImage();true",
      );
      await wait(
        "!!document.querySelector('.space-paste-notice.is-error') && window.imageCalls.length===1",
      );
      await until(
        async () =>
          Boolean(
            await page.evaluate(
              "window.probeDoc.content.includes('Alpha ZZ') && !window.probeDoc.content.includes('](assets/') && document.querySelectorAll('.space-asset-image').length===0",
            ),
          ),
        'canceled image paste',
      );
      assert.match(
        String(
          await page.evaluate("document.querySelector('.space-paste-notice.is-error').textContent"),
        ),
        /not inserted because the document changed/i,
      );
    });
  },
);
test(
  'switching to review waits for a pending image import before snapshotting the draft',
  writingOptions,
  async () => {
    await writingPage('# 文档\n\n正文', async (page) => {
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      await page.evaluate(
        `(() => {
          pick('p',2);
          window.holdImage=true;
          const bytes=Uint8Array.from(atob(window.pngBase64),char=>char.charCodeAt(0));
          const file=new File([bytes],'shot.png',{type:'image/png'});
          const data=new DataTransfer();data.items.add(file);
          el.dispatchEvent(new ClipboardEvent('paste',{clipboardData:data,bubbles:true,cancelable:true}));
        })();true`,
      );
      await wait('window.imageCalls.length===1 && !!window.releaseImage');
      await page.evaluate("document.querySelector('.space-mode-switch').click();true");
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.equal(
        await page.evaluate(
          "!window.probeDoc.content.includes('](assets/') && !document.querySelector('.space-markdown-review-content')",
        ),
        true,
      );
      await page.evaluate('window.releaseImage();true');
      await wait("!!document.querySelector('.space-markdown-review-content')");
      await wait("window.probeDoc.content.includes('](assets/')");
      await wait("!!document.querySelector('.space-markdown-review-content img')");
      assert.equal(
        await page.evaluate(
          "document.querySelector('.space-markdown-review-content img').getAttribute('src').startsWith('blob:')",
        ),
        true,
      );
    });
  },
);
test(
  'dropping image files uses the drop position instead of the current selection',
  writingOptions,
  async () => {
    await writingPage('# 文档\n\n第一段\n\n第二段落内容', async (page) => {
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      await page.evaluate(
        `(() => {
          pick('p',0);
          const target=[...el.querySelectorAll('p')][1];
          const range=document.createRange();
          range.setStart(target.firstChild,target.firstChild.nodeValue.length);
          range.setEnd(target.firstChild,target.firstChild.nodeValue.length);
          const rect=range.getBoundingClientRect();
          const bytes=Uint8Array.from(atob(window.pngBase64),char=>char.charCodeAt(0));
          const file=new File([bytes],'shot.png',{type:'image/png'});
          const data=new DataTransfer();data.items.add(file);
          const event=new Event('drop',{bubbles:true,cancelable:true});
          Object.defineProperties(event,{dataTransfer:{value:data},clientX:{value:Math.round(rect.right+1)},clientY:{value:Math.round(rect.top+rect.height/2)}});
          el.dispatchEvent(event);
        })();true`,
      );
      await wait("document.querySelectorAll('.space-asset-image').length===1");
      await wait("window.probeDoc.content.includes('](assets/')");
      const saved = String(await page.evaluate('window.probeDoc.content'));
      assert.ok(saved.indexOf('第一段') < saved.indexOf('第二段落内容'));
      assert.ok(saved.indexOf('第二段落内容') < saved.indexOf('](assets/'));
    });
  },
);
test(
  'autosave and status details keep toolbar, caret and scroll anchored',
  writingOptions,
  async () => {
    await writingPage('Alpha', async (page) => {
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      assert.equal(
        await page.evaluate("!!document.querySelector('.space-save-trigger:enabled')"),
        true,
      );
      await page.evaluate(
        `window.hold=true;pick('p',1);window.geometry=()=>[document.querySelector('.space-format-bar').getBoundingClientRect().top,el.querySelector('p').getBoundingClientRect().top,document.querySelector('.space-paper-wrap').scrollTop];window.before=geometry();document.execCommand('insertText',false,'Z');true`,
      );
      await wait('!!window.release');
      assert.equal(await page.evaluate('String(before)===String(geometry())'), true);
      await page.evaluate("document.querySelector('.space-save-trigger').click();true");
      await wait("!!document.querySelector('.space-draft-safety')");
      assert.equal(
        await page.evaluate('String(before)===String(geometry()) && document.activeElement===el'),
        true,
      );
      await page.evaluate("key('Escape');window.hold=false;window.release();true");
      await wait("!!document.querySelector('.space-mode-switch-knob.is-saved')");
      assert.equal(
        await page.evaluate(
          "String(before)===String(geometry()) && !document.querySelector('.space-save-popover')",
        ),
        true,
      );
    });
  },
);
test(
  'the draft options sit in the document footer so the mode switch keeps its seat',
  writingOptions,
  async () => {
    await writingPage(
      '# 文档\n\n正文',
      async (page) => {
        const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
        const seats = `JSON.stringify(['.space-outline-toggle','.space-mode-switch','.space-zoom-tools'].map(selector => Math.round(document.querySelector(selector).getBoundingClientRect().left)))`;
        const before = await page.evaluate(seats);
        await page.evaluate("document.querySelector('.space-mode-switch').click();true");
        await wait("!!document.querySelector('.space-format-bar [aria-label=Link]')");
        await wait("!!document.querySelector('.space-save-trigger')");
        assert.equal(await page.evaluate(seats), before);
        assert.equal(
          await page.evaluate(
            "!!document.querySelector('.space-doc-status .space-save-trigger') && !document.querySelector('.space-top .space-save-trigger')",
          ),
          true,
        );
      },
      '',
      [],
      false,
    );
  },
);
test('the block handles center on the first text line', writingOptions, async () => {
  await writingPage('# 标题\n\n正文', async (page) => {
    const settle = () =>
      page.evaluate(
        'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))',
      );
    const geometry = async (selector: string) => {
      await page.evaluate(
        `(()=>{const block=el.querySelector('${selector}');const r=block.getBoundingClientRect();block.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,clientX:r.left+5,clientY:r.top+5}));return true})()`,
      );
      await settle();
      return JSON.parse(
        String(
          await page.evaluate(`JSON.stringify((()=>{
            const block=el.querySelector('${selector}');
            const bar=document.querySelector('.space-block-tools');
            const blockRect=block.getBoundingClientRect();
            const barRect=bar.getBoundingClientRect();
            const range=document.createRange();
            range.selectNodeContents(block);
            const line=[...range.getClientRects()].filter(r=>r.height>0).sort((a,b)=>a.top-b.top)[0];
            const buttons=[...bar.querySelectorAll('button')].map(b=>b.getBoundingClientRect());
            return {lineCenter:(line.top+line.bottom)/2, barCenter:barRect.top+barRect.height/2, heights:buttons.map(r=>r.height), centers:buttons.map(r=>r.top+r.height/2)};
          })())`),
        ),
      );
    };
    for (const selector of ['p', 'h1']) {
      const result = (await geometry(selector)) as {
        lineCenter: number;
        barCenter: number;
        heights: number[];
        centers: number[];
      };
      assert.ok(Math.abs(result.barCenter - result.lineCenter) <= 1, JSON.stringify(result));
      assert.deepEqual(
        result.heights.map((height) => Math.round(height)),
        [26, 26],
        JSON.stringify(result),
      );
      for (const center of result.centers)
        assert.ok(Math.abs(center - result.lineCenter) <= 1, JSON.stringify(result));
    }
  });
});
test(
  'caret and block handles stay on the first text line at every zoom',
  writingOptions,
  async () => {
    const filler = Array.from({ length: 10 }, (_, index) => `填充段落 ${index + 1}。`).join('\n\n');
    const source = [
      '# 标题',
      '',
      '第一段',
      '',
      '第二段',
      '',
      '- 列表一',
      '- 列表二',
      '',
      '> 引用一',
      '',
      '```js',
      'const x = 1;',
      '```',
      '',
      filler,
      '',
      '结尾',
    ].join('\n');
    await writingPage(source, async (page) => {
      const settle = () =>
        page.evaluate(
          'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))',
        );
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      const setCaret = async (needle: string) => {
        await page.evaluate('el.focus();true');
        await settle();
        await page.evaluate(`(()=>{
        const block=[...el.querySelectorAll(':scope > *')].find(b=>b.textContent.includes(${JSON.stringify(needle)}));
        const walker=document.createTreeWalker(block,NodeFilter.SHOW_TEXT);
        let node=null;
        while(walker.nextNode()){if(walker.currentNode.textContent.trim()){node=walker.currentNode;break;}}
        getSelection().collapse(node,0);
        return true;
      })()`);
        await settle();
      };
      const measure = async (needle: string) => {
        await page.evaluate(`(()=>{
        const block=[...el.querySelectorAll(':scope > *')].find(b=>b.textContent.includes(${JSON.stringify(needle)}));
        const rect=block.getBoundingClientRect();
        block.dispatchEvent(new PointerEvent('pointermove',{bubbles:true,clientX:rect.left+5,clientY:rect.top+5}));
        return true;
      })()`);
        await settle();
        await settle();
        return JSON.parse(
          String(
            await page.evaluate(`JSON.stringify((()=>{
            const block=[...el.querySelectorAll(':scope > *')].find(b=>b.textContent.includes(${JSON.stringify(needle)}));
            const walker=document.createTreeWalker(block,NodeFilter.SHOW_TEXT);
            let node=null;
            while(walker.nextNode()){if(walker.currentNode.textContent.trim()){node=walker.currentNode;break;}}
            const range=document.createRange();
            range.selectNode(node);
            const line=[...range.getClientRects()].filter(r=>r.height>0).sort((a,b)=>a.top-b.top)[0];
            const cursor=document.querySelector('.prosemirror-virtual-cursor').getBoundingClientRect();
            const bar=document.querySelector('.space-block-tools').getBoundingClientRect();
            const selection=getSelection();
            return {
              lineCenter:(line.top+line.bottom)/2,
              caretCenter:(cursor.top+cursor.bottom)/2,
              handleCenter:(bar.top+bar.bottom)/2,
              lineLeft:line.left,
              caretLeft:cursor.left,
              active:document.activeElement===el,
              selectionInBlock:block.contains(selection.anchorNode),
              zoom:getComputedStyle(document.querySelector('.space-doc-stage')).zoom,
            };
          })())`),
          ),
        ) as {
          lineCenter: number;
          caretCenter: number;
          handleCenter: number;
          lineLeft: number;
          caretLeft: number;
          active: boolean;
          selectionInBlock: boolean;
          zoom: string;
        };
      };
      const assertAligned = (measured: Awaited<ReturnType<typeof measure>>) => {
        assert.ok(measured.active && measured.selectionInBlock, JSON.stringify(measured));
        assert.ok(
          Math.abs(measured.caretCenter - measured.lineCenter) <= 1,
          JSON.stringify(measured),
        );
        assert.ok(Math.abs(measured.caretLeft - measured.lineLeft) <= 2, JSON.stringify(measured));
        assert.ok(
          Math.abs(measured.handleCenter - measured.lineCenter) <= 1,
          JSON.stringify(measured),
        );
      };
      for (const [zoom, clicks] of [
        ['1', 0],
        ['1.1', 1],
        ['1.3', 2],
      ] as const) {
        for (let click = 0; click < clicks; click += 1) {
          await page.evaluate(
            'document.querySelector(\'.space-zoom-tools [aria-label="Zoom in"]\').click();true',
          );
        }
        if (clicks > 0) {
          await wait(
            `getComputedStyle(document.querySelector('.space-doc-stage')).zoom==='${zoom}'`,
          );
          await settle();
        }
        for (const needle of ['标题', '第二段', '列表一', '引用一', 'const x']) {
          await setCaret(needle);
          assertAligned(await measure(needle));
        }
        await page.evaluate(
          "(()=>{document.querySelector('.space-paper-wrap').scrollTop=160;return true})()",
        );
        await settle();
        await setCaret('第二段');
        assertAligned(await measure('第二段'));
        await page.evaluate("document.querySelector('.space-paper-wrap').scrollTop=0;true");
        await settle();
      }
      for (let index = 0; index < 3; index += 1) {
        await page.evaluate(
          'document.querySelector(\'.space-zoom-tools [aria-label="Zoom out"]\').click();true',
        );
      }
      await wait("getComputedStyle(document.querySelector('.space-doc-stage')).zoom==='1'");
      await page.setViewport(1000, 800);
      await settle();
      await setCaret('第二段');
      assertAligned(await measure('第二段'));
    });
  },
);
test('the virtual caret is centered on the current line text size', writingOptions, async () => {
  await writingPage('# 标题\n\n正文', async (page) => {
    const settle = () =>
      page.evaluate(
        'new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))',
      );
    const caret = async (selector: string) => {
      await page.evaluate('el.focus();true');
      await settle();
      await page.evaluate(
        `(()=>{const node=el.querySelector('${selector}');getSelection().collapse(node.firstChild,0);return true})()`,
      );
      await settle();
      return JSON.parse(
        String(
          await page.evaluate(`JSON.stringify((()=>{
              const node=el.querySelector('${selector}');
              const cursor=document.querySelector('.prosemirror-virtual-cursor');
              const rect=cursor.getBoundingClientRect();
              const line=node.getBoundingClientRect();
              const cs=getComputedStyle(node);return {height:rect.height, top:rect.top, bottom:rect.bottom, fontSize:parseFloat(cs.fontSize), lineHeight:parseFloat(cs.lineHeight), lineTop:line.top, lineBottom:line.bottom};
            })())`),
        ),
      );
    };
    const paragraph = await caret('p');
    assert.ok(Math.abs(paragraph.height - paragraph.fontSize) <= 1, JSON.stringify(paragraph));
    assert.ok(
      Math.abs(
        (paragraph.top + paragraph.bottom) / 2 - (paragraph.lineTop + paragraph.lineHeight / 2),
      ) <= 1,
      JSON.stringify(paragraph),
    );
    const heading = await caret('h1');
    assert.ok(Math.abs(heading.height - heading.fontSize) <= 1, JSON.stringify(heading));
    assert.ok(
      Math.abs((heading.top + heading.bottom) / 2 - (heading.lineTop + heading.lineHeight / 2)) <=
        2,
      JSON.stringify(heading),
    );
  });
});

test(
  'failed autosave opens nonmodal options without moving the narrow editor',
  writingOptions,
  async () => {
    await writingPage('Alpha', async (page) => {
      await page.setViewport(320, 740);
      const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
      await wait('!!document.querySelector(\'.space-format-bar [aria-label="More tools"]\')');
      await page.evaluate(
        `window.fail='INVALID_RESPONSE';pick('p',2);window.topY=el.getBoundingClientRect().top;document.execCommand('insertText',false,'Z');true`,
      );
      await wait("!!document.querySelector('.space-save-popover .space-draft-safety')");
      assert.equal(
        await page.evaluate(
          `topY===el.getBoundingClientRect().top && document.activeElement===el && getSelection().anchorOffset===3`,
        ),
        true,
      );
      assert.equal(
        await page.evaluate(
          `(()=>{const p=document.querySelector('.space-save-popover'),r=p.getBoundingClientRect();return r.x>=0&&r.right<=innerWidth&&p.scrollWidth<=p.clientWidth&&p.contains(document.elementFromPoint(r.x+20,r.y+20))})()`,
        ),
        true,
      );
      await page.evaluate("key('Escape',{keyCode:27});true");
      await wait("!document.querySelector('.space-save-popover')");
      assert.equal(
        await page.evaluate(
          "!!document.querySelector('.space-mode-switch-knob.is-error') && document.activeElement===el",
        ),
        true,
      );
      await page.evaluate("document.querySelector('.space-save-trigger').click();true");
      await wait("!!document.querySelector('.space-save-popover')");
    });
  },
);
test(
  'link dialog gives IME and consumed keys priority over dismissal and Tab',
  writingOptions,
  async () => {
    await writingPage('Alpha', async (page) => {
      await page.evaluate("pick('p',0,5);tool('Link');true");
      await until(
        async () =>
          Boolean(await page.evaluate("!!document.querySelector('.space-link-editor input')")),
        'link input',
      );
      assert.equal(
        await page.evaluate(`(()=>{
 const form=document.querySelector('.space-link-editor form'),input=form.querySelector('input');
 input.value='候选';
 const last=form.querySelector('[type=submit]');last.focus();
 return last.dispatchEvent(new KeyboardEvent('keydown',{key:'Tab',isComposing:true,cancelable:true,bubbles:true}))&&document.activeElement===last;
 })()`),
        true,
      );
      await page.evaluate(`window.input=document.querySelector('.space-link-editor input');input.focus();
 for(const composing of [true,false]){
 const e=new KeyboardEvent('keydown',{key:'Escape',isComposing:composing,cancelable:true,bubbles:true});
 if(!composing)e.preventDefault();input.dispatchEvent(e);
 }true`);
      assert.equal(await page.evaluate("input.isConnected&&input.value==='候选'"), true);
      await page.evaluate(
        "input.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));true",
      );
      await until(
        async () => Boolean(await page.evaluate('!input.isConnected&&document.activeElement===el')),
        'normal Escape',
      );
    });
  },
);

async function reopenWriting(page: BrowserPage) {
  await page.evaluate("document.querySelector('.space-mode-switch').click();true");
  await until(
    async () =>
      Boolean(
        await page.evaluate(
          "!document.querySelector('.space-format-bar') && !!document.querySelector('.space-paper')",
        ),
      ),
    'review',
  );
  await page.evaluate(
    "window.reviewLinks=Array.from(document.querySelectorAll('.space-paper a'),a=>a.getAttribute('href'));document.querySelector('.space-mode-switch').click();true",
  );
  await until(
    async () =>
      Boolean(
        await page.evaluate("!!document.querySelector('.space-format-bar [aria-label=Link]')"),
      ),
    'reopen',
  );
  await page.evaluate("window.el=document.querySelector('.ProseMirror');true");
}
test(
  'portable links survive paste review and reopen while rejected links report text fallback',
  writingOptions,
  async () => {
    const urls = [
      'https://example.org/a',
      '#part',
      'guide.md',
      '/docs/install',
      '//example.org/doc',
      'mailto:a@example.org',
      'tel:123',
    ];
    await writingPage('Alpha', async (page) => {
      const html =
        '<p>' +
        [...urls, 'javascript:alert(1)', 'data:text/html,1', 'vbscript:foo', 'java&#9;script:foo']
          .map((url, i) => '<a href="' + url + '">item' + i + '</a>')
          .join(' ') +
        '</p>';
      await page.evaluate("pick('p',5);paste(" + JSON.stringify(html) + ');true');
      assert.deepEqual(
        await page.evaluate("Array.from(el.querySelectorAll('a'),a=>a.getAttribute('href'))"),
        urls,
      );
      assert.equal(
        await page.evaluate(
          "!!document.querySelector('.space-paste-notice')&&el.textContent.includes('item10')",
        ),
        true,
      );
      await reopenWriting(page);
      assert.deepEqual(await page.evaluate('reviewLinks'), urls);
      assert.deepEqual(
        await page.evaluate("Array.from(el.querySelectorAll('a'),a=>a.getAttribute('href'))"),
        urls,
      );
      await page.evaluate("pick('a',1);tool('Link');true");
      await until(
        async () =>
          Boolean(await page.evaluate("!!document.querySelector('.space-link-editor input')")),
        'edit portable link',
      );
      await page.evaluate(
        "const address=document.querySelector('.space-link-editor input');address.value='../relative.md';address.form.requestSubmit();true",
      );
      await until(
        async () =>
          Boolean(
            await page.evaluate("el.querySelector('a')?.getAttribute('href')==='../relative.md'"),
          ),
        'relative address',
      );
      await reopenWriting(page);
      assert.deepEqual(await page.evaluate('reviewLinks'), ['../relative.md', ...urls.slice(1)]);
    });
  },
);
test(
  'Word list identities restarts and literal markers survive undo and reopening',
  writingOptions,
  async () => {
    const word = (id: string, n: number, mark: string, label: string) =>
      '<p style="mso-list:l' +
      id[0] +
      ' level' +
      n +
      ' lfo' +
      id[1] +
      '"><span style="mso-list:Ignore">' +
      mark +
      ' </span>' +
      label +
      '</p>';
    const html =
      word('01', 1, '1.', 'A') +
      word('01', 2, '•', 'child') +
      word('01', 1, '2.', 'B') +
      word('12', 1, '1.', 'C') +
      word('12', 1, '1.', 'D') +
      word('12', 1, '5.', 'E') +
      word('13', 1, '6.', 'F') +
      word('13', 1, 'iv.', 'Roman') +
      word('13', 1, 'a)', 'Letter');
    await writingPage('Start', async (page) => {
      await page.evaluate("pick('p',5);paste(" + JSON.stringify(html) + ');true');
      const check = async () => {
        assert.deepEqual(
          await page.evaluate(
            "Array.from(el.querySelectorAll(':scope > ol'),o=>[o.start,o.querySelectorAll(':scope > .milkdown-list-item-block').length])",
          ),
          [
            [1, 2],
            [1, 1],
            [1, 1],
            [5, 1],
            [6, 1],
          ],
        );
        assert.equal(
          await page.evaluate(
            "!!el.querySelector('ol ul')&&el.textContent.includes('iv. Roman')&&el.textContent.includes('a) Letter')",
          ),
          true,
        );
      };
      await check();
      assert.equal(await page.evaluate("!!document.querySelector('.space-paste-notice')"), true);
      await page.evaluate("tool('Undo');true");
      assert.equal(await page.evaluate('el.textContent'), 'Start');
      await page.evaluate("tool('Redo');true");
      await reopenWriting(page);
      await check();
    });
  },
);

const dshLinks = `
 import {documentIdFromDshResource,dshSpaceResourceFor} from './adapters/dsh/client/resource-reference.ts';
 window.openedDocs=[];
 Object.assign(adapter.navigation,{parseDocumentLink:documentIdFromDshResource,createDocumentLink:dshSpaceResourceFor,openDocument:id=>window.openedDocs.push(id)});
`;
const internalAddress = 'dsh-resource://space/doc-1';

test(
  'DSH resource survives actual editor clipboard HTML and routes only through the adapter',
  writingOptions,
  async () => {
    await writingPage(
      '[Original](' + internalAddress + ')\n\nNext',
      async (page) => {
        const clip = await page.evaluate(`(()=>{
 pick('p a',0,8);
 const data=new DataTransfer();
 el.dispatchEvent(new ClipboardEvent('copy',{clipboardData:data,bubbles:true,cancelable:true}));
 return data.getData('text/html');
 })()`);
        assert.match(String(clip), /href="dsh-resource:\/\/space\/doc-1"/);
        await page.evaluate(
          "pick(':scope > p:nth-of-type(2)',4);paste(" + JSON.stringify(clip) + ');true',
        );
        assert.deepEqual(
          await page.evaluate("Array.from(el.querySelectorAll('a'),a=>a.getAttribute('href'))"),
          [internalAddress, internalAddress],
        );
        await reopenWriting(page);
        assert.deepEqual(await page.evaluate('reviewLinks'), [internalAddress, internalAddress]);
        assert.equal(
          await page.evaluate("probeDoc.content.split('dsh-resource://space/doc-1').length"),
          3,
        );
        await page.evaluate("document.querySelector('.space-mode-switch').click();true");
        await until(
          async () =>
            Boolean(await page.evaluate("!!document.querySelector('.space-markdown-review a')")),
          'review link ready',
        );
        assert.deepEqual(
          await page.evaluate(
            `(()=>{const a=document.querySelector('.space-markdown-review a');const allowed=a.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true}));return [allowed,a.target,openedDocs]})()`,
          ),
          [false, '', ['doc-1']],
        );
      },
      dshLinks,
    );
  },
);
test(
  'editing a DSH link label and changing its address preserve the resource across saves',
  writingOptions,
  async () => {
    await writingPage(
      '[Original](' + internalAddress + ') body',
      async (page) => {
        const wait = (expr: string) =>
          until(async () => Boolean(await page.evaluate(expr)), expr, 40);
        await page.evaluate("pick('p a',1);tool('Link');true");
        await wait("!!document.querySelector('.space-link-editor input')");
        await page.evaluate(
          `window.applyLink=(name,href)=>{const [address,label]=document.querySelectorAll('.space-link-editor input');if(href)address.value=href;label.value=name;address.form.requestSubmit()};applyLink('Renamed');true`,
        );
        await wait("!document.querySelector('.space-link-editor')");
        await reopenWriting(page);
        assert.deepEqual(await page.evaluate("[reviewLinks,el.querySelector('a').textContent]"), [
          [internalAddress],
          'Renamed',
        ]);
        await page.evaluate("pick('a',1);tool('Link');true");
        await wait("!!document.querySelector('.space-link-editor input')");
        await page.evaluate("applyLink('Renamed','dsh-resource://space/doc%2F2');true");
        await wait("!document.querySelector('.space-link-editor')");
        await reopenWriting(page);
        assert.deepEqual(
          await page.evaluate(
            "[reviewLinks,el.querySelector('a').textContent,el.querySelector('a').getAttribute('href')]",
          ),
          [['dsh-resource://space/doc%2F2'], 'Renamed', 'dsh-resource://space/doc%2F2'],
        );
      },
      dshLinks,
    );
  },
);
test(
  'unrecognized resource links stay inert and degrade explicitly on paste',
  writingOptions,
  async () => {
    await writingPage('[Original](' + internalAddress + ')\n\nStart', async (page) => {
      assert.equal(await page.evaluate("!!el.querySelector('a[href]')"), false);
      await page.evaluate(
        `pick(':scope > p:nth-of-type(2)',5);paste('<p><a href="dsh-resource://space/doc-1">Unknown</a></p>');true`,
      );
      await until(
        async () => Boolean(await page.evaluate("!!document.querySelector('.space-paste-notice')")),
        'unsupported reference explained',
      );
      assert.equal(
        await page.evaluate("!el.querySelector('a[href]') && el.textContent.includes('Unknown')"),
        true,
      );
      await reopenWriting(page);
      assert.equal(
        await page.evaluate(
          "probeDoc.content.includes('[Original](dsh-resource://space/doc-1)')&&!document.querySelector('.ProseMirror a[href]')",
        ),
        true,
      );
    });
  },
);
test(
  'DSH link creation rejects foreign and dangerous URLs even with a host parser',
  writingOptions,
  async () => {
    await writingPage(
      'Alpha',
      async (page) => {
        await page.evaluate("pick('p',0,5);tool('Link');true");
        await until(
          async () =>
            Boolean(await page.evaluate("!!document.querySelector('.space-link-editor input')")),
          'link creation ready',
        );
        for (const href of [
          'unknown://space/1',
          'dsh-resource://other/doc-1',
          'javascript://space/1',
          'data://space/1',
          'dsh-resource://space/',
        ]) {
          await page.evaluate(
            "(()=>{const a=document.querySelector('.space-link-editor input');a.value=" +
              JSON.stringify(href) +
              ';a.form.requestSubmit()})();true',
          );
          assert.equal(
            await page.evaluate(
              "!!document.querySelector('.space-link-editor [role=alert]')&&!el.querySelector('a')",
            ),
            true,
          );
        }
        await page.evaluate(
          "(()=>{const a=document.querySelector('.space-link-editor input');a.value='dsh-resource://space/doc%2F2';a.form.requestSubmit()})();true",
        );
        await until(
          async () => Boolean(await page.evaluate("!!el.querySelector('a[href]')")),
          'created internal link',
        );
        assert.deepEqual(
          await page.evaluate(
            `(()=>{const a=el.querySelector('a');const allowed=a.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true}));return [allowed,a.target,openedDocs]})()`,
          ),
          [false, '', ['doc/2']],
        );
        await reopenWriting(page);
        assert.deepEqual(await page.evaluate('reviewLinks'), ['dsh-resource://space/doc%2F2']);
      },
      dshLinks,
    );
  },
);

// Opt in locally. Timing varies by machine and is not a CI assertion.
if (process.env.COSPACE_EDITOR_BENCH === '1') {
  for (const surface of ['page', 'sidebar'] as const) {
    test('editor performance ' + surface, { timeout: 600000 }, async () => {
      for (const kind of ['5000', '50000', '200000', 'list', 'table']) {
        const text =
          kind === 'list'
            ? '- short task item\n'.repeat(500)
            : kind === 'table'
              ? (
                  '| name | value |\n| --- | --- |\n' +
                  '| item | value |\n'.repeat(20) +
                  '\n'
                ).repeat(20)
              : ('abcdefgh'.repeat(31) + '\n\n').repeat(Number(kind) / 250);
        const entry = surfaceEntry(surface).replace(
          'window.probeDoc = documentState;',
          'documentState.content=' +
            JSON.stringify('Example\n\n' + text) +
            ';window.probeDoc = documentState;',
        );
        await withBrowserPage(entry, async (page) => {
          await page.setViewport(surface === 'page' ? 1280 : 600, 850);
          await until(
            async () =>
              Boolean(await page.evaluate("!!document.querySelector('.space-markdown-review')")),
            'loaded',
          );
          const result = await page.evaluate(`(async()=>{
 const frame=()=>new Promise(r=>requestAnimationFrame(r)), now=()=>performance.now(),q=s=>document.querySelector(s);
 const open=[],close=[],input=[],command=[],long=[];
 const observer=new PerformanceObserver(records=>{for(const entry of records.getEntries())long.push(entry.duration)});
 observer.observe({type:'longtask'});
 const enter=async edit=>{
 const start=now();q('.space-mode-switch').click();
 const target=edit?'.space-format-bar [aria-label=Link]':'.space-markdown-review';
 for(let n=0;!q(target);n++){if(n>240)throw Error('mode change failed');await frame()}
 await frame();
 if(document.querySelectorAll('.ProseMirror').length!==Number(edit)||document.querySelectorAll('.space-format-bar').length!==Number(edit))throw Error('unexpected editor count');
 return now()-start;
 };
 const first=await enter(true);await enter(false);
 for(let n=0;n<20;n++){open.push(await enter(true));close.push(await enter(false))}
 await enter(true);const el=q('.ProseMirror');el.focus();getSelection().collapse(el.querySelector('p').firstChild,0);
 await frame();long.length=0;
 for(let n=0;n<105;n++){
 await frame();const start=now();
 if(!document.execCommand('insertText',false,'X'))throw Error('input failed');
 const sync=now()-start;
 await frame();await frame();
 if(n>=5){input.push(now()-start);command.push(sync)}
 }
 observer.disconnect();
 if(!el.textContent.includes('X'.repeat(105))||window.__errors.length)throw Error('input mismatch');
 const stats=values=>[.5,.95].map(p=>Math.round(values.sort((a,b)=>a-b)[Math.ceil(p*values.length)-1]*10)/10);
 const flush=await enter(false);
 if(!probeDoc.content.includes('X'.repeat(105)))throw Error('save mismatch');
 return {first:Math.round(first),open:stats(open),close:stats(close),input:stats(input),command:stats(command),long:long.length,flush:Math.round(flush)};
 })()`);
          console.log(JSON.stringify({ surface, kind, result }));
        });
      }
    });
  }
}

for (const side of ['page', 'sidebar'] as const) {
  test(
    'mode changes retain the visible repeated paragraph in both directions ' + side,
    writingOptions,
    async () => {
      const entry = surfaceEntry(side).replace(
        'window.probeDoc = documentState;',
        'documentState.content=Array.from({length:120},(_,i)=>i%4?"Repeated paragraph":"## Section").join("\\n\\n");window.probeDoc = documentState;',
      );
      await withBrowserPage(entry, async (page) => {
        await page.setViewport(side === 'page' ? 1200 : 480, 740);
        const wait = (expression: string) =>
          until(async () => Boolean(await page.evaluate(expression)), expression);
        await wait("document.querySelectorAll('.space-paper p').length===90");
        await page.evaluate(`
 window.wrap=document.querySelector('.space-paper-wrap');
 window.edge=()=>document.querySelector('.space-format-bar')?.getBoundingClientRect().bottom??wrap.getBoundingClientRect().top;
 window.offset=i=>wrap.querySelectorAll('.space-paper p')[i].getBoundingClientRect().top-edge();
 window.place=i=>wrap.scrollTop+=offset(i)-5;
 window.settle=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))));
 window.flip=()=>document.querySelector('.space-mode-switch').click();place(48);settle()`);
        for (const [index, ready] of [
          [48, '.space-format-bar [aria-label=Bold]'],
          [61, '.space-markdown-review p'],
        ] as const) {
          await page.evaluate('place(' + index + ');settle()');
          const before = Number(await page.evaluate('offset(' + index + ')'));
          await page.evaluate('flip();true');
          await wait("!!document.querySelector('" + ready + "')");
          await page.evaluate('settle()');
          const delta = Math.abs(Number(await page.evaluate('offset(' + index + ')')) - before);
          assert.ok(
            delta <=
              Number(
                await page.evaluate(
                  "parseFloat(getComputedStyle(wrap.querySelector('.space-paper p')).lineHeight)",
                ),
              ),
            side + ' paragraph drift in px: ' + delta,
          );
        }
      });
    },
  );
}
test('layout-only updates do not reparse unchanged review markdown', writingOptions, async () => {
  const entry = surfaceEntry('page').replace(
    "    import React from 'react';",
    `
 import React from 'react';
 import MarkdownIt from 'markdown-it';
 const original=MarkdownIt.prototype.parse;
 window.parses=0;
 MarkdownIt.prototype.parse=function(...args){window.parses++;return original.apply(this,args)};
 `,
  );
  await withBrowserPage(entry, async (page) => {
    await until(
      async () =>
        Boolean(
          await page.evaluate(
            "window.parses>0&&!!document.querySelector('.space-markdown-review')",
          ),
        ),
      'review mounted',
    );
    await page.evaluate(
      'window.settle=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))));settle()',
    );
    await page.evaluate("window.parses=0;window.dispatchEvent(new Event('resize'));settle()");
    assert.equal(await page.evaluate('window.parses'), 0);
  });
});

test(
  'delayed save restores the last reading position and respects scroll limits',
  writingOptions,
  async () => {
    await writingPage(
      Array.from({ length: 120 }, (_, i) => 'Line ' + i + ' word '.repeat(12)).join('\n\n'),
      async (page) => {
        const wait = (expr: string) => until(async () => Boolean(await page.evaluate(expr)), expr);
        await page.evaluate(`window.wrap=el.closest('.space-paper-wrap');window.flip=()=>document.querySelector('.space-mode-switch').click();
 window.settle=()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true))));
 window.hold=true;pick('p',0);document.execCommand('insertText',false,'x');flip();true`);
        await wait('!!window.release');
        await page.evaluate(
          `wrap.scrollTop+=el.querySelectorAll('p')[72].getBoundingClientRect().top-document.querySelector('.space-format-bar').getBoundingClientRect().bottom-3;window.hold=false;window.release();true`,
        );
        await wait("!!document.querySelector('.space-markdown-review')");
        await page.evaluate('settle()');
        assert.ok(
          Number(
            await page.evaluate(
              "Math.abs(wrap.querySelectorAll('.space-paper p')[72].getBoundingClientRect().top-wrap.getBoundingClientRect().top-3)",
            ),
          ) < 3,
        );
        await page.evaluate('wrap.scrollTop=wrap.scrollHeight;flip();true');
        await wait("!!document.querySelector('.space-format-bar [aria-label=Bold]')");
        await page.evaluate('settle()');
        assert.ok(
          Number(await page.evaluate('wrap.scrollHeight-wrap.scrollTop-wrap.clientHeight')) <= 1,
        );
        await page.evaluate('wrap.scrollTop=0;flip();true');
        await wait("!!document.querySelector('.space-markdown-review')");
        await page.evaluate('settle()');
        assert.equal(await page.evaluate('wrap.scrollTop'), 0);
      },
    );
  },
);

test(
  'thirty mode cycles dispose editor views and leave one working toolbar',
  writingOptions,
  async () => {
    const entry = surfaceEntry('page').replace(
      "    import React from 'react';",
      `
 import React from 'react';
 import {EditorView} from '@milkdown/kit/prose/view';
 import {NodeSelection} from '@milkdown/kit/prose/state';
 const listeners=new Set();
 const add=document.addEventListener.bind(document),remove=document.removeEventListener.bind(document);
 document.addEventListener=(type,fn,...args)=>{if(type==='selectionchange')listeners.add(fn);add(type,fn,...args)};
 document.removeEventListener=(type,fn,...args)=>{if(type==='selectionchange')listeners.delete(fn);remove(type,fn,...args)};
 const focus=EditorView.prototype.focus;
 EditorView.prototype.focus=function(){window.currentView=this;focus.call(this)};
 window.selectBlock=()=>{
   const view=window.currentView;
   view.dispatch(view.state.tr.setSelection(NodeSelection.create(view.state.doc,0)));
   return listeners.has(view.input.hideSelectionGuard);
 };
 window.hasGuard=()=>listeners.has(window.currentView.input.hideSelectionGuard);
 const destroy=EditorView.prototype.destroy;
 window.disposed=0;
 EditorView.prototype.destroy=function(){destroy.call(this);if(this.isDestroyed)window.disposed++};
 `,
    );
    await withBrowserPage(entry, async (page) => {
      await page.setViewport(1100, 800);
      await until(
        async () =>
          Boolean(await page.evaluate("!!document.querySelector('.space-markdown-review')")),
        'loaded',
      );
      const result = await page.evaluate(`(async()=>{
 const frame=()=>new Promise(r=>requestAnimationFrame(r));
 async function change(selector){
 document.querySelector('.space-mode-switch').click();
 for(let i=0;i<100&&!document.querySelector(selector);i++)await frame();
 if(!document.querySelector(selector))throw Error('mode unavailable');
 }
 let leaked=0;
 for(let i=0;i<30;i++){
 await change('.space-format-bar [aria-label=Bold]');
 if(document.querySelectorAll('.space-format-bar').length!==1||document.querySelectorAll('.ProseMirror').length!==1)throw Error('duplicate editing surface');
 document.querySelector('.ProseMirror').focus();
 document.querySelector('.space-format-heading').dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
 if(!window.selectBlock())throw Error('missing selection guard');
 await change('.space-markdown-review');
 await frame();
 if(window.hasGuard())leaked++;
 if(document.querySelector('.space-format-bar,.ProseMirror'))throw Error('stale editing surface');
 }
 await change('.space-format-bar [aria-label=Bold]');
 const el=document.querySelector('.ProseMirror');el.focus();
 const text=el.querySelector('p').firstChild;
 getSelection().setBaseAndExtent(text,0,text,5);document.dispatchEvent(new Event('selectionchange'));
 document.querySelector('.space-format-bar [aria-label=Bold]').click();
 await frame();
 return [window.disposed,el.querySelectorAll('strong').length,window.__errors.length,leaked];
 })()`);
      assert.deepEqual(result, [30, 1, 0, 0]);
    });
  },
);

for (const surface of ['page', 'sidebar'] as const)
  for (const locale of ['en', 'zh']) {
    test(
      `responsive toolbar preserves keyboard commands on ${surface} in ${locale}`,
      writingOptions,
      async () => {
        const entry = surfaceEntry(surface)
          .replace('translate,en', 'translate,' + locale)
          .replace('translate(en', 'translate(' + locale)
          .replace(
            'window.probeDoc = documentState;',
            `documentState.content='Alpha';window.probeDoc=documentState;`,
          )
          .replace('const root = createRoot', 'window.label=t;const root = createRoot');
        await withBrowserPage(entry, async (page) => {
          const run = (code: string) => page.evaluate(code);
          const wait = (expr: string) => until(async () => Boolean(await run(expr)), expr);
          const resize = async (w: number) => {
            await run(
              `bar.style.inlineSize='${w}px';new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(()=>requestAnimationFrame(()=>r(true)))))`,
            );
          };
          await page.setViewport(1400, 850);
          await wait("!!document.querySelector('.space-mode-switch')");
          await run(
            `window.q=s=>document.querySelector(s);window.flip=()=>q('.space-mode-switch').click();true`,
          );

          await run('flip();true');
          await wait("!!q('.space-format-bar')");
          await run(`
 window.bar=q('.space-format-bar');window.editor=q('.ProseMirror');
 window.btn=k=>[...bar.querySelectorAll('button')].find(b=>b.ariaLabel===label(k));
 window.more=()=>btn('toolbar.more');
 window.active=()=>document.activeElement;
 window.esc=()=>active().dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true,cancelable:true}));
 window.inside=()=>{const m=q('.space-format-menu'),b=bar.getBoundingClientRect(),r=m.getBoundingClientRect(),f=active().getBoundingClientRect();
 const names=[...bar.querySelectorAll('button[aria-label]')].map(x=>x.ariaLabel);
 return r.left>=b.left&&r.right<=b.right&&r.bottom<=innerHeight&&m.scrollWidth<=m.clientWidth+1&&f.top>=r.top&&f.bottom<=r.bottom&&new Set(names).size===names.length};
 editor.focus();getSelection().collapse(editor.querySelector('p').firstChild,5);document.execCommand('insertText',false,'X');true`);
          await resize(960);
          await wait("!!btn('format.undo')&&!btn('format.undo').disabled");
          for (const name of ['undo', 'redo']) {
            await run(`btn('format.${name}').focus();true`);
            await resize(104);
            assert.equal(await run('active()===more()'), true, 'history command moved into More');
            await page.pressEnter();
            await wait(`active()===btn('format.${name}')`);
            assert.equal(await run('inside()'), true, 'More fits');
            await resize(320);
            assert.equal(
              await run(`active()===btn('format.${name}')&&!q('.space-format-menu')`),
              true,
            );
            await resize(104);
            await page.pressEnter();
            await wait(`active()===btn('format.${name}')`);
            await page.pressEnter();
            await wait(
              `editor.textContent==='${name === 'undo' ? 'Alpha' : 'AlphaX'}'&&active()===editor`,
            );
            await run(
              "editor.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));true",
            );
            await resize(600);
            assert.equal(await run('active()===editor'), true);
            await run(
              "editor.dispatchEvent(new CompositionEvent('compositionend',{bubbles:true}));true",
            );
          }
          await resize(320);
          await run('more().focus();true');
          await page.pressEnter();
          await wait("!!btn('format.rule')");
          await run("btn('format.rule').focus();true");
          await resize(104);
          assert.equal(
            await run("inside()&&active()===btn('format.rule')"),
            true,
            'last action stays visible',
          );
          await run('esc();true');
          await wait('active()===more()');
          await resize(320);
          await run("q('.space-format-heading').focus();true");
          await page.pressEnter();
          await resize(104);
          assert.equal(await run('inside()'), true, 'heading fits');
          await run('esc();true');
          await wait("active()===q('.space-format-heading')");
          await run('esc();true');
          await wait('active()===editor');
          await run("document.execCommand('insertText',false,'Y');flip();true");
          await wait("!!q('.space-markdown-review')&&probeDoc.content.includes('AlphaXY')");
          await run('flip();true');
          await wait("q('.ProseMirror')?.textContent==='AlphaXY'");
          await run("window.bar=q('.space-format-bar');true");
          await resize(960);
          await run("btn('format.table').click();true");
          await wait("!!q('.ProseMirror td p')");
          await run(
            "q('.ProseMirror').focus();getSelection().collapse(q('.ProseMirror td p'),0);document.dispatchEvent(new Event('selectionchange'));true",
          );
          await wait("!!btn('format.tools')");
          await run("btn('format.tools').focus();true");
          await page.pressEnter();
          await resize(104);
          assert.equal(await run('inside()'), true, 'table fits');
          await page.setViewport(160, 450);
          await run("window.wrap=bar.closest('.space-paper-wrap');wrap.scrollLeft=48;true");
          await resize(104);
          assert.equal(
            await run(
              'Math.abs(bar.getBoundingClientRect().left-wrap.getBoundingClientRect().left)<=1 && inside()',
            ),
            true,
            'horizontal scrolling keeps menu visible',
          );
          await page.setViewport(1400, 850);
          await run('esc();true');
          await wait('active()===more()');
          await page.pressEnter();
          await wait("!!btn('format.tools')");
          await run("btn('format.tools').focus();true");
          await page.pressEnter();
          await resize(600);
          assert.equal(await run('inside()'), true);
          await run('esc();true');
          await wait("active()===btn('format.tools')");
        });
      },
    );
  }

test(
  'custom slash picker filters, cancels, respects composition and inserts in one undo step',
  writingOptions,
  async () => {
    await writingPage('Alpha', async (page) => {
      const run = (s: string) => page.evaluate(s);
      const wait = (s: string) => until(async () => Boolean(await run(s)), s);
      await run(`window.fly=()=>document.querySelector('.space-insert-menu');
 pick('p',5);document.execCommand('insertParagraph');document.execCommand('insertText',false,'/');true`);
      await wait('!!fly()');
      assert.equal(
        await run("!document.querySelector('.milkdown-slash-menu,.milkdown-block-handle')"),
        true,
      );
      await run("key('Escape');true");
      await wait('!fly()');
      assert.equal(await run('el.textContent'), 'Alpha/');
      await run("document.execCommand('insertText',false,'path');true");
      assert.equal(await run('!!fly()'), false);
      await run(
        "document.execCommand('insertParagraph');document.execCommand('insertText',false,'/head');true",
      );
      await wait('!!fly()');
      await run("key('Enter',{isComposing:true});true");
      assert.equal(await run('!!fly()&&!el.querySelector("h2")'), true);
      await run("key('ArrowDown');true");
      await wait("fly().querySelector('[aria-selected=true]').textContent==='Heading 2'");
      await page.pressEnter();
      await wait("!!el.querySelector('h2')&&!fly()");
      assert.equal(await run("document.activeElement===el&&el.textContent==='Alpha/path'"), true);
      await run("tool('Undo');true");
      await wait("el.textContent==='Alpha/path/head'");
    });
  },
);
test(
  'custom block handles cancel cleanly, insert below and reorder without losing content',
  writingOptions,
  async () => {
    await writingPage('Alpha\n\nBeta', async (page) => {
      const run = (s: string) => page.evaluate(s);
      const wait = (s: string) => until(async () => Boolean(await run(s)), s);
      await run(`window.hover=e=>e.dispatchEvent(new PointerEvent('pointermove',{bubbles:true}));
 window.action=name=>document.querySelector('.space-editor-floats [aria-label="'+name+'"]');
 hover(el.querySelector('p'));true`);
      await wait("!!action('Insert block below')");
      await run("action('Insert block below').click();true");
      await wait("!!action('Heading 2')");
      await run(
        "document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));true",
      );
      await wait("!action('Heading 2')");
      assert.equal(
        await run("el.querySelectorAll(':scope > p').length===2&&writes.length===0"),
        true,
      );
      await run("hover(el.querySelector('p'));true");
      await wait("!!action('Insert block below')");
      await run("action('Insert block below').click();true");
      await wait("!!action('Heading 2')");
      await run("action('Heading 2').click();true");
      await wait("!!el.querySelector('p+h2+p')");
      await run("tool('Undo');true");
      await wait("el.querySelectorAll(':scope > p').length===2");
      await run("hover(el.querySelector('p'));true");
      await wait("!!action('Move block')");
      await run("action('Move block').click();true");
      await wait("!!action('Move down')");
      await run("action('Move down').click();true");
      await wait("el.textContent==='BetaAlpha'");
      await run("tool('Undo');true");
      await wait("el.textContent==='AlphaBeta'");
    });
  },
);
test(
  'custom table controls preserve header, alignment, history and persisted cell order',
  writingOptions,
  async () => {
    await writingPage('| A | B |\n| --- | --- |\n| x | y |\n| u | v |', async (page) => {
      const run = (s: string) => page.evaluate(s);
      const wait = (s: string) => until(async () => Boolean(await run(s)), s);
      await run(`window.action=name=>document.querySelector('.space-editor-floats [aria-label="'+name+'"]');
 pick('td p');true`);
      await wait("!!action('Row options')");
      assert.equal(
        await run(
          "!el.querySelector('.milkdown-table-block .handle,.milkdown-table-block .cell-handle,.milkdown-table-block .add-button')",
        ),
        true,
      );
      for (const [menu, item, check] of [
        ['Row options', 'Move down', "el.querySelector('td').textContent==='u'"],
        ['Column options', 'Align center', "el.querySelector('th').style.textAlign==='center'"],
        ['Column options', 'Move right', "el.querySelector('th').textContent==='B'"],
      ]) {
        await run("pick('td p');true");
        await wait("!!action('" + menu + "')");
        await run("action('" + menu + "').click();true");
        await wait("!!action('" + item + "')");
        await run("action('" + item + "').click();true");
        await wait(check!);
      }
      await run("document.querySelector('.space-mode-switch').click();true");
      await wait("!!document.querySelector('.space-markdown-review table')");
      await run("document.querySelector('.space-mode-switch').click();true");
      await wait("!!document.querySelector('.ProseMirror table')");
      assert.deepEqual(
        await run(
          "[...document.querySelectorAll('.ProseMirror td,.ProseMirror th')].map(n=>n.textContent)",
        ),
        ['B', 'A', 'v', 'u', 'y', 'x'],
      );
      assert.equal(
        await run("document.querySelectorAll('.ProseMirror th')[1].style.textAlign"),
        'center',
      );
    });
  },
);

test(
  'sidebar block tools stay reachable after horizontal scrolling and ignore cancelled drops',
  writingOptions,
  async () => {
    await withBrowserPage(
      surfaceEntry('sidebar').replace(
        'window.probeDoc = documentState;',
        "documentState.content='Alpha\\n\\nBeta';window.probeDoc=documentState;",
      ),
      async (page) => {
        const run = (s: string) => page.evaluate(s);
        const wait = (s: string) => until(async () => Boolean(await run(s)), s);
        await page.setViewport(320, 540);
        await wait("!!document.querySelector('.space-mode-switch')");
        await run("document.querySelector('.space-mode-switch').click();true");
        await wait("!!document.querySelector('.space-format-bar')");
        await run(`window.wrap=document.querySelector('.space-paper-wrap');window.el=document.querySelector('.ProseMirror');window.paras=()=>el.querySelectorAll(':scope>p');window.h=k=>document.querySelector('.space-block-tools [data-axis='+k+']');
 window.pointer=(el,type,x=0,y=0)=>el.dispatchEvent(new PointerEvent('pointer'+type,{clientX:x,clientY:y,bubbles:true}));
 wrap.scrollLeft=120;pointer(paras()[0],'move');true`);
        await wait("!!h('block')");
        assert.equal(
          await run(
            `['insert','block'].every(k=>{const b=h(k),r=b.getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&b.contains(document.elementFromPoint(r.x+10,r.y+10))})`,
          ),
          true,
        );
        await run(
          `window.dragBlock=cancel=>{const r=paras()[1].getBoundingClientRect();pointer(h('block'),'down',8,8);pointer(window,'move',110,r.y+10);if(cancel)pointer(window,'cancel');pointer(window,'up',110,r.y+10)};dragBlock(true);true`,
        );
        assert.equal(await run('el.textContent'), 'AlphaBeta');
        await run('dragBlock(false);true');
        await wait("el.textContent==='BetaAlpha'");
        await run("pointer(paras()[0],'move');true");
        await wait("!!h('insert')");
        await run("h('insert').click();true");
        await wait("!!document.querySelector('.space-insert-menu:focus-within')");
        assert.equal(
          await run(
            `(()=>{const r=document.querySelector('.space-insert-menu').getBoundingClientRect();return r.left>=0&&r.right<=innerWidth&&r.top>=document.querySelector('.space-format-bar').getBoundingClientRect().bottom&&r.bottom<=innerHeight})()`,
          ),
          true,
        );
        await run("document.querySelector('.space-mode-switch').click();true");
        await wait("!!document.querySelector('.space-markdown-review')");
        assert.equal(
          await run(
            "!document.querySelector('.space-editor-floats')&&probeDoc.content.indexOf('Beta')<probeDoc.content.indexOf('Alpha')",
          ),
          true,
        );
      },
    );
  },
);

test(
  'slash dismissal keeps a literal path literal and protects code and table cells',
  writingOptions,
  async () => {
    await writingPage('Alpha\n\n| A | B |\n| --- | --- |\n| x | y |', async (page) => {
      const run = (s: string) => page.evaluate(s);
      const wait = (s: string) => until(async () => Boolean(await run(s)), s);
      await run(`window.fly=()=>document.querySelector('.space-insert-menu');
 pick('p',0,5);document.execCommand('insertText',false,'/');true`);
      await wait('!!fly()');
      await run("key('Escape');true");
      await wait('!fly()');
      await run("document.execCommand('insertText',false,'code');true");
      assert.equal(await run('!!fly()'), false);
      await run("pick('td p',0,1);document.execCommand('insertText',false,'/');true");
      assert.equal(await run('!!fly()'), false);
      await run("pick('p',0,5);true");
      await wait('!document.querySelector(\'[aria-label="Code block"]\').disabled');
      await run("tool('Code block');true");
      await wait("!!el.querySelector('pre')");
      await run("pick('pre code',0,5);document.execCommand('insertText',false,'/');true");
      assert.equal(await run('!!fly()'), false);
    });
  },
);
test(
  'table drag keeps headers fixed, moves rows and columns, and supports undo',
  writingOptions,
  async () => {
    await writingPage('| A | B |\n| --- | --- |\n| x | y |\n| u | v |', async (page) => {
      const run = (s: string) => page.evaluate(s);
      const wait = (s: string) => until(async () => Boolean(await run(s)), s);
      await run(`window.toolFor=k=>document.querySelector('.space-block-tools [data-axis='+k+']');
 window.hoverCell=()=>el.querySelector('td').dispatchEvent(new PointerEvent('pointermove',{bubbles:true}));
 window.dragTo=(k,n)=>{
 const r=el.querySelectorAll('th,td')[n].getBoundingClientRect();
 const send=(target,type)=>target.dispatchEvent(new PointerEvent('pointer'+type,{clientX:type==='down'?0:r.x+14,clientY:type==='down'?0:r.y+12,bubbles:true}));
 send(toolFor(k),'down');send(window,'move');send(window,'up');
 };hoverCell();true`);
      await wait("!!toolFor('row')");
      await run("dragTo('row',0);true");
      assert.equal(await run('el.textContent'), 'ABxyuv');
      for (const [k, n, text] of [
        ['row', 4, 'ABuvxy'],
        ['column', 3, 'BAyxvu'],
      ]) {
        await run('hoverCell();true');
        await wait("!!toolFor('row')");
        await run(`dragTo('${k}',${n});true`);
        await wait(`el.textContent==='${text}'`);
        assert.equal(
          await run(`(() => {
          const selected=el.querySelector('.selectedCell');
          if(!selected)return false;
          const highlight=getComputedStyle(selected,'::after');
          return highlight.position==='absolute'&&getComputedStyle(selected).position==='relative'&&highlight.backgroundColor!=='rgba(0, 0, 0, 0)';
        })()`),
          true,
          'the moved axis has a visible selection',
        );
        await run("tool('Undo');true");
        await wait("el.textContent==='ABxyuv'");
      }
    });
  },
);

test(
  'the slash menu and toolbar share block types without extra save or undo steps',
  writingOptions,
  async () => {
    await writingPage('Alpha', async (page) => {
      const run = (s: string) => page.evaluate(s);
      const wait = (s: string) => until(async () => Boolean(await run(s)), s);
      await run(`window.choose=label=>document.querySelector('.space-insert-menu [aria-label="'+label+'"]');
 pick('p',5);document.execCommand('insertParagraph');true`);
      for (const [name, selector] of [
        ['Task list', 'ul li'],
        ['Numbered list', 'ol li'],
        ['Quote', 'blockquote p'],
        ['Code block', 'pre'],
        ['Divider', 'hr'],
        ['Insert table', 'table th'],
      ]) {
        await run(
          "el.focus();getSelection().collapse(el.lastElementChild,0);document.execCommand('insertText',false,'/');true",
        );
        await wait(`!!choose('${name}')`);
        await run(`choose('${name}').click();true`);
        await wait(`!!el.querySelector('${selector}')`);
        assert.equal(
          await run(
            "el.querySelector('p').textContent==='Alpha'&&!el.querySelector(':scope > p+p')&&document.activeElement===el",
          ),
          true,
          name,
        );
        await run("tool('Undo');true");
        await wait("el.textContent==='Alpha/'");
        await run("el.focus();document.execCommand('delete');true");
        await wait("el.textContent==='Alpha'");
      }
    });
  },
);

test(
  'slash filtering resumes after composition without running the candidate Enter',
  writingOptions,
  async () => {
    const entry = surfaceEntry('page')
      .replace('translate,en', 'translate,zh')
      .replace('translate(en', 'translate(zh')
      .replace(
        'window.probeDoc = documentState;',
        "documentState.content='Alpha';window.probeDoc=documentState;",
      );
    await withBrowserPage(entry, async (page) => {
      const run = (s: string) => page.evaluate(s);
      const wait = (s: string) => until(async () => Boolean(await run(s)), s);
      await wait("!!document.querySelector('.space-mode-switch')");
      await run("document.querySelector('.space-mode-switch').click();true");
      await wait("!!document.querySelector('.space-format-bar')");
      await run(`window.el=document.querySelector('.ProseMirror');window.fly=()=>document.querySelector('.space-insert-menu');
 el.focus();getSelection().collapse(el.querySelector('p').firstChild,5);document.execCommand('insertParagraph');document.execCommand('insertText',false,'/');true`);
      await wait('!!fly()');
      await run("el.dispatchEvent(new CompositionEvent('compositionstart',{bubbles:true}));true");
      await wait('!fly()');
      await run(
        "document.execCommand('insertText',false,'表格');el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',isComposing:true,bubbles:true}));true",
      );
      assert.equal(await run("!fly()&&!el.querySelector('table')"), true);
      await run(
        "el.dispatchEvent(new CompositionEvent('compositionend',{data:'表格',bubbles:true}));true",
      );
      await wait("fly()?.querySelector('[aria-selected=true]')?.textContent==='插入表格'");
      await page.pressEnter();
      await wait("!!el.querySelector('table')&&!fly()");
    });
  },
);

test('pasted slash text stays literal through Enter and save', writingOptions, async () => {
  await writingPage('Alpha', async (page) => {
    const run = (s: string) => page.evaluate(s);
    const wait = (s: string) => until(async () => Boolean(await run(s)), s);
    await run(`window.fly=()=>document.querySelector('.space-insert-menu');
 pick('p',5);document.execCommand('insertParagraph');true`);
    await wait(
      "el.querySelectorAll(':scope>p').length===2 && el.lastElementChild.textContent===''",
    );
    await run("paste('', '/code');true");
    await wait("el.lastElementChild.textContent==='/code'");
    assert.equal(await run('!!fly()'), false);
    await page.pressEnter();
    await wait(
      "!el.querySelector('pre') && el.querySelectorAll(':scope>p').length>=3 && el.textContent==='Alpha/code'",
    );
    await run("document.querySelector('.space-mode-switch').click();true");
    await wait("!!document.querySelector('.space-markdown-review')");
    assert.equal(
      await run(
        "probeDoc.content.split('\\n').includes('/code') && !probeDoc.content.includes('```')",
      ),
      true,
    );
    await run("document.querySelector('.space-mode-switch').click();true");
    await wait("document.querySelector('.ProseMirror')?.textContent==='Alpha/code'");
  });
});

test('pasted HTML slash heading stays literal through Enter', writingOptions, async () => {
  await writingPage('Alpha', async (page) => {
    const run = (s: string) => page.evaluate(s);
    const wait = (s: string) => until(async () => Boolean(await run(s)), s);
    await run(`window.fly=()=>document.querySelector('.space-insert-menu');
 pick('p',5);document.execCommand('insertParagraph');true`);
    await wait(
      "el.querySelectorAll(':scope>p').length===2 && el.lastElementChild.textContent===''",
    );
    await run("paste('<p>/head</p>','');true");
    await wait("el.textContent==='Alpha/head'");
    assert.equal(await run('!!fly()'), false);
    await page.pressEnter();
    await wait(
      "!el.querySelector('h1,h2,h3,h4,h5,h6') && el.querySelectorAll(':scope>p').length>=3 && el.textContent==='Alpha/head'",
    );
    await run("document.querySelector('.space-mode-switch').click();true");
    await wait("!!document.querySelector('.space-markdown-review')");
    assert.equal(
      await run(
        "probeDoc.content.split('\\n').includes('/head') && !/^#{1,6} \\/head/m.test(probeDoc.content)",
      ),
      true,
    );
    await run("document.querySelector('.space-mode-switch').click();true");
    await wait("document.querySelector('.ProseMirror')?.textContent==='Alpha/head'");
  });
});

test(
  'dismissing an unmatched slash query keeps the restored query literal',
  writingOptions,
  async () => {
    await writingPage('Alpha', async (page) => {
      const run = (s: string) => page.evaluate(s);
      const wait = (s: string) => until(async () => Boolean(await run(s)), s);
      await run(`window.fly=()=>document.querySelector('.space-insert-menu');
 pick('p',5);document.execCommand('insertParagraph');document.execCommand('insertText',false,'/');true`);
      await wait('!!fly()');
      await run("document.execCommand('insertText',false,'headx');true");
      await wait('!fly()');
      await run("key('Escape');true");
      await run("document.execCommand('delete');true");
      await wait("el.textContent==='Alpha/head'");
      assert.equal(await run('!!fly()'), false);
      await page.pressEnter();
      await wait(
        "!el.querySelector('h1,h2,h3,h4,h5,h6') && el.querySelectorAll(':scope>p').length>=3 && el.textContent==='Alpha/head'",
      );
    });
  },
);

test('slash command history undo redo keeps restored text literal', writingOptions, async () => {
  await writingPage('Alpha', async (page) => {
    const run = (s: string) => page.evaluate(s);
    const wait = (s: string) => until(async () => Boolean(await run(s)), s);
    await run(`window.fly=()=>document.querySelector('.space-insert-menu');
 pick('p',5);document.execCommand('insertParagraph');document.execCommand('insertText',false,'/quote');true`);
    await wait("fly()?.querySelector('[aria-selected=true]')?.textContent==='Quote'");
    await page.pressEnter();
    await wait("!!el.querySelector('blockquote') && !fly() && el.textContent==='Alpha'");
    await run("tool('Undo');true");
    await wait("el.textContent==='Alpha/quote' && !el.querySelector('blockquote')");
    assert.equal(await run('!!fly()'), false);
    await run("tool('Redo');true");
    await wait("!!el.querySelector('blockquote')");
    assert.equal(await run('!!fly()'), false);
    await run("tool('Undo');true");
    await wait("el.textContent==='Alpha/quote' && !el.querySelector('blockquote')");
    await page.pressEnter();
    await wait(
      "!el.querySelector('blockquote') && el.querySelectorAll(':scope>p').length>=3 && el.textContent==='Alpha/quote'",
    );
  });
});

test('rapid slash input updates the query before the candidate Enter', writingOptions, async () => {
  await writingPage('Alpha', async (page) => {
    const run = (s: string) => page.evaluate(s);
    const wait = (s: string) => until(async () => Boolean(await run(s)), s);
    await run(`window.fly=()=>document.querySelector('.space-insert-menu');
 pick('p',5);document.execCommand('insertParagraph');
 document.execCommand('insertText',false,'/');
 document.execCommand('insertText',false,'he');
 document.execCommand('insertText',false,'ad');true`);
    await wait("fly()?.querySelector('[aria-selected=true]')?.textContent==='Heading 1'");
    await page.pressEnter();
    await wait("!!el.querySelector('h1') && !fly() && el.textContent==='Alpha'");
  });
});

test(
  'remote markdown replaces a slash draft without opening the menu',
  writingOptions,
  async () => {
    await withBrowserPage(
      `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {MarkdownEditor} from './packages/review-ui/src/markdown-editor.tsx';
      import {translate,en} from './packages/review-ui/src/locale.ts';
      const t=(key,vars)=>translate(en,key,vars);
      function App(){
        const ref=React.createRef();
        const [markdown,setMarkdown]=React.useState('Alpha');
        window.setRemote=setMarkdown;
        window.localMarkdown=markdown;
        return <MarkdownEditor markdown={markdown} editorRef={ref} onChange={setMarkdown} t={t} />;
      }
      createRoot(document.getElementById('root')).render(<App/>);
    `,
      async (page) => {
        const run = (s: string) => page.evaluate(s);
        const wait = (s: string) => until(async () => Boolean(await run(s)), s);
        await wait("!!document.querySelector('.ProseMirror')");
        await run(`window.el=document.querySelector('.ProseMirror');
 window.fly=()=>document.querySelector('.space-insert-menu');
 el.focus();getSelection().collapse(el.querySelector('p').firstChild,5);
 document.dispatchEvent(new Event('selectionchange'));
 document.execCommand('insertParagraph');document.execCommand('insertText',false,'/');true`);
        await wait('!!fly()');
        await wait("window.localMarkdown.includes('/')");
        await run("window.setRemote('/code');true");
        await wait("el.textContent==='/code'");
        await wait('!fly()');
        await run(`el.focus();getSelection().collapse(el.querySelector('p').firstChild,5);
 document.dispatchEvent(new Event('selectionchange'));true`);
        await page.pressEnter();
        await wait(
          "!el.querySelector('pre') && el.querySelectorAll(':scope>p').length>=2 && el.textContent==='/code'",
        );
      },
    );
  },
);

test(
  'keyboard users reach block move actions and return focus after cancel',
  writingOptions,
  async () => {
    await writingPage('Alpha\n\nBeta', async (page) => {
      const run = (s: string) => page.evaluate(s);
      const wait = (s: string) => until(async () => Boolean(await run(s)), s);
      await run("pick('p',0);true");
      await wait("!!document.querySelector('.space-block-tools [data-axis=block]')");
      await run(
        "window.blocks=()=>[...el.querySelectorAll(':scope>p')].map(n=>n.textContent);true",
      );
      await page.pressKey('Tab', 'Tab', 9);
      assert.equal(
        await run("document.activeElement?.getAttribute('aria-label')"),
        'Insert block below',
      );
      await page.pressKey('Tab', 'Tab', 9);
      assert.equal(await run("document.activeElement?.getAttribute('aria-label')"), 'Move block');
      await page.pressEnter();
      await wait('!!document.querySelector(\'.space-insert-menu [aria-label="Move down"]\')');
      assert.equal(
        await run(
          'document.querySelector(\'.space-insert-menu [aria-label="Move up"]\').disabled===true && document.querySelector(\'.space-insert-menu [aria-label="Move down"]\').disabled===false',
        ),
        true,
      );
      await page.pressKey('Escape', 'Escape', 27);
      await wait("!document.querySelector('.space-insert-menu')");
      assert.equal(await run("document.activeElement?.getAttribute('aria-label')"), 'Move block');
      assert.deepEqual(await run('blocks()'), ['Alpha', 'Beta']);
      assert.equal(await run('writes.length'), 0);
      await page.pressEnter();
      await wait('!!document.querySelector(\'.space-insert-menu [aria-label="Move down"]\')');
      await page.pressEnter();
      await wait("el.textContent==='BetaAlpha'");
      assert.equal(await run('document.activeElement===el'), true);
      assert.equal(
        await run("el.querySelector('p:last-child').contains(getSelection().anchorNode)"),
        true,
      );
      await run("tool('Undo');true");
      await wait("el.textContent==='AlphaBeta'");
      await run("tool('Redo');true");
      await wait("el.textContent==='BetaAlpha'");
      await run("document.querySelector('.space-mode-switch').click();true");
      await wait("!!document.querySelector('.space-markdown-review')");
      assert.equal(
        await run(
          "probeDoc.content.indexOf('Beta')>=0 && probeDoc.content.indexOf('Beta')<probeDoc.content.indexOf('Alpha')",
        ),
        true,
      );
      await run("document.querySelector('.space-mode-switch').click();true");
      await wait("document.querySelector('.ProseMirror')?.textContent==='BetaAlpha'");
    });
  },
);

test(
  'real pointer movement reaches the block handle and moves the block',
  writingOptions,
  async () => {
    await writingPage('Alpha\n\nBeta', async (page) => {
      const run = (s: string) => page.evaluate(s);
      const wait = (s: string) => until(async () => Boolean(await run(s)), s);
      const rect = async (selector: string) =>
        JSON.parse(
          String(
            await run(
              `JSON.stringify((()=>{const r=document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}})())`,
            ),
          ),
        ) as { x: number; y: number };
      const block = await rect('.ProseMirror > p:nth-of-type(2)');
      await page.moveMouse(block.x - 40, block.y);
      await wait("!!document.querySelector('.space-block-tools [data-axis=block]')");
      const handle = await rect('.space-block-tools [data-axis=block]');
      await page.click(handle);
      await wait('!!document.querySelector(\'.space-insert-menu [aria-label="Move up"]\')');
      const option = await rect('.space-insert-menu [aria-label="Move up"]');
      await page.click(option);
      await wait("el.textContent==='BetaAlpha'");
    });
  },
);

test('document typography matches across reading and editing', writingOptions, async () => {
  const source = [
    '# 标题',
    '正文',
    '## 第二节',
    '### Three',
    '#### Four',
    '##### Five',
    '###### MixedCase',
    '> 单段',
    '后续正文',
    '> 首段\n>\n> 末段',
    '> 外层\n>\n> > 内层',
    '- one\n- two\n  - nested',
    '1. first\n2. second',
    '- [ ] todo\n- [x] done',
    '| Key | Value |\n| --- | --- |\n| Alpha | Beta |',
    '行内 `inline`',
    '```js\nconst n = 1;\n```',
    '---',
    '结尾',
  ].join('\n\n');
  await writingPage(
    source,
    async (page) => {
      const styles = async (selector: string) =>
        JSON.parse(
          String(
            await page.evaluate(`(() => {
              const root = document.querySelector('${selector}');
              const origin = root.getBoundingClientRect();
              const all = query => [...root.querySelectorAll(query)];
              const blocks = all('h1,h2,h3,h4,h5,h6,:scope > p,blockquote,ul,ol,table,pre,hr,p > code').map(node => {
                const s = getComputedStyle(node), r = node.getBoundingClientRect();
                return {tag: node.tagName, border:s.borderBottomWidth, size:s.fontSize, weight:s.fontWeight,
                  leading:s.lineHeight, before:s.marginTop, after:s.marginBottom, transform:s.textTransform,
                  style:s.fontStyle, top:Math.round(r.top-origin.top), height:Math.round(r.height)};
              });
              const lines = [];
              const walker = document.createTreeWalker(root,NodeFilter.SHOW_TEXT);
              while (walker.nextNode()) {
                const key = walker.currentNode.data.trim();
                if (!key || walker.currentNode.parentElement.closest('.label-wrapper')) continue;
                const range = document.createRange();
                range.selectNodeContents(walker.currentNode);
                const r = range.getBoundingClientRect();
                lines.push([key, r.left - origin.left, r.top - origin.top]);
              }
              return JSON.stringify({blocks,lines,
                quotes:all('blockquote > :last-child').map(n=>getComputedStyle(n).marginBottom),
                cells:all('th,td').map(n => {
                  const s = getComputedStyle(n.querySelector('p') || n);
                  return [s.marginTop, s.marginBottom];
                })});
            })()`),
          ),
        );
      const read = await styles('.space-markdown-review-content');
      await page.evaluate("document.querySelector('.space-mode-switch').click();true");
      await until(
        async () => Boolean(await page.evaluate("!!document.querySelector('.ProseMirror h6')")),
        'editor headings',
      );
      const edit = await styles('.ProseMirror');
      // Exercise both boundary widgets without mutating the live editor state.
      assert.equal(
        await page.evaluate(`(() => {
          const editor = document.querySelector('.ProseMirror');
          const copy = editor.cloneNode(false);
          const widget = editor.querySelector('.ProseMirror-widget');
          copy.append(widget.cloneNode(false), editor.querySelector('h1').cloneNode(true),
            editor.querySelector(':scope > p:last-of-type').cloneNode(true), widget.cloneNode(false));
          editor.after(copy);
          const aligned = getComputedStyle(copy.children[1]).marginTop === '0px' &&
            getComputedStyle(copy.children[2]).marginBottom === '0px';
          copy.remove();
          return aligned;
        })()`),
        true,
      );
      for (const mode of [read, edit]) {
        assert.deepEqual(mode.quotes, ['0px', '0px', '0px', '0px']);
        assert.deepEqual(mode.cells, Array(4).fill(['0px', '0px']));
        const block = (tag: string) =>
          mode.blocks.find((item: { tag: string }) => item.tag === tag);
        assert.equal(block('H1').border, '0px');
        assert.equal(block('H2').border, '0px');
        assert.equal(block('H1').before, '0px');
        assert.equal(block('H6').transform, 'none');
        assert.equal(mode.blocks.at(-1).after, '0px');
        assert.equal(block('HR').height, 1);
      }
      assert.deepEqual(edit.blocks, read.blocks);
      assert.deepEqual(edit.lines, read.lines);
    },
    '',
    [],
    false,
  );

  // Pending changes are displayed in review mode.
  const from = source.indexOf('第二节');
  const suggestions = [
    {
      id: 'typography',
      status: 'pending',
      baseVersion: 0,
      from,
      to: from + 3,
      expected: '第二节',
      replacement: '新章节',
      order: 1,
      createdAt: '2026-12-24T10:00:00.000Z',
    },
  ];
  await writingPage(
    source,
    async (page) => {
      const marks = await page.evaluate(`(() => {
        const heading = document.querySelector('.space-markdown-review-content h2');
        const removed = heading.querySelector('.space-suggestion-delete');
        const added = heading.querySelector('.space-suggestion-insert');
        return removed?.textContent === '第二节' && added?.textContent === '新章节' &&
          getComputedStyle(removed).textDecorationLine === 'line-through' &&
          getComputedStyle(added).textDecorationLine === 'none' &&
          getComputedStyle(removed).color !== getComputedStyle(added).color;
      })()`);
      assert.equal(marks, true);
    },
    '',
    suggestions,
    false,
  );
});
