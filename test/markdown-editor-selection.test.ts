import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Schema } from '@milkdown/kit/prose/model';
import { AllSelection, NodeSelection, TextSelection } from '@milkdown/kit/prose/state';
import { GapCursor } from '@milkdown/kit/prose/gapcursor';
import { pendingSelectionAt, textSelectionAt } from '../packages/review-ui/src/editor-selection.ts';
import { chromeBinary, until, withBrowserPage } from './support/browser.ts';

const schema = new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: {
      content: 'inline*',
      group: 'block',
      parseDOM: [{ tag: 'p' }],
      toDOM: () => ['p', 0],
    },
    horizontal_rule: {
      group: 'block',
      atom: true,
      selectable: true,
      parseDOM: [{ tag: 'hr' }],
      toDOM: () => ['hr'],
    },
    text: { group: 'inline' },
  },
});
const paragraph = (value: string) => schema.node('paragraph', null, schema.text(value));

test('text selection helpers stay inside inline content at document boundaries', () => {
  const rule = schema.node('horizontal_rule');
  const doc = schema.node('doc', null, [paragraph('Alpha'), rule, paragraph('Beta')]);
  for (const [from, to] of [
    [0, 0],
    [doc.content.size, doc.content.size],
    [7, 8],
    [0, doc.content.size],
    [-20, doc.content.size + 20],
  ] as const) {
    const selection = textSelectionAt(doc, from, to);
    assert.ok(selection instanceof TextSelection);
    assert.equal(selection.$from.parent.inlineContent, true);
    assert.equal(selection.$head.parent.inlineContent, true);
  }
  const atomOnly = schema.node('doc', null, [rule]);
  const selection = textSelectionAt(atomOnly, 0, atomOnly.content.size);
  assert.equal(selection instanceof TextSelection, false);
  assert.equal(selection.from, 0);
  assert.equal(selection.to, atomOnly.content.size);
});

test('pending selection restoration keeps non-text selection semantics intact', () => {
  const rule = schema.node('horizontal_rule');
  const doc = schema.node('doc', null, [paragraph('Alpha'), rule, paragraph('Beta')]);
  const all = new AllSelection(doc);
  const restoredAll = pendingSelectionAt(doc, all, 0, doc.content.size);
  assert.ok(restoredAll instanceof AllSelection);
  assert.equal(restoredAll.from, 0);
  assert.equal(restoredAll.to, doc.content.size);

  const node = NodeSelection.create(doc, 7);
  const restoredNode = pendingSelectionAt(doc, node, 7, 8);
  assert.ok(restoredNode instanceof NodeSelection);
  assert.equal(restoredNode.from, 7);
  assert.equal(restoredNode.to, 8);

  const changed = schema.node('doc', null, [paragraph('Changed'), rule, paragraph('Beta')]);
  assert.equal(pendingSelectionAt(changed, all, 0, changed.content.size), null);
  assert.equal(pendingSelectionAt(changed, node, 7, 8), null);
  const normalizedText = pendingSelectionAt(
    changed,
    textSelectionAt(doc, 0, doc.content.size),
    0,
    changed.content.size,
  );
  assert.ok(normalizedText instanceof TextSelection);
  assert.equal(normalizedText.$from.parent.inlineContent, true);
  assert.equal(normalizedText.$head.parent.inlineContent, true);

  const gapDoc = schema.node('doc', null, [rule]);
  const gap = new GapCursor(gapDoc.resolve(0));
  const restoredGap = pendingSelectionAt(schema.node('doc', null, [rule]), gap, 0, 0);
  assert.ok(restoredGap instanceof GapCursor);
  assert.equal(restoredGap.from, 0);
  assert.equal(pendingSelectionAt(schema.node('doc', null, [paragraph('Beta')]), gap, 0, 0), null);
});

test('review editor code only creates text selections through the normalizing helper', () => {
  const sourceRoot = fileURLToPath(new URL('../packages/review-ui/src/', import.meta.url));
  const rawConstruction = /\bTextSelection\.create\s*\(|\bnew TextSelection\s*\(/;
  const offenders = readdirSync(sourceRoot, { recursive: true })
    .map(String)
    .filter((name) => /\.tsx?$/.test(name) && name !== 'editor-selection.ts')
    .filter((name) => rawConstruction.test(readFileSync(path.join(sourceRoot, name), 'utf8')));
  assert.deepEqual(offenders, []);
});

interface GapDoubleClickResult {
  warnings: string[];
  textSelection: boolean;
  fromInline: boolean;
  toInline: boolean;
  clickedParent: string;
  selectionParent: string;
}

test(
  'gap cursor mixed rich HTML image paste inserts at the gap without replacing a block',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 30000 },
  async () => {
    const entry = `
      import { Schema } from '@milkdown/kit/prose/model';
      import { EditorState } from '@milkdown/kit/prose/state';
      import { EditorView } from '@milkdown/kit/prose/view';
      import { GapCursor } from '@milkdown/kit/prose/gapcursor';
      import { imageAssetsPlugin } from './packages/review-ui/src/editor-images.ts';
      window.__warnings = [];
      console.warn = (...args) => window.__warnings.push(args.join(' '));
      const schema = new Schema({ nodes: {
        doc: { content: 'block+' },
        paragraph: { content: 'inline*', group: 'block', parseDOM: [{ tag: 'p' }], toDOM: () => ['p', 0] },
        horizontal_rule: { group: 'block', atom: true, selectable: true, parseDOM: [{ tag: 'hr' }], toDOM: () => ['hr'] },
        image: {
          inline: true, group: 'inline',
          attrs: { src: { default: '' }, alt: { default: '' }, title: { default: '' } },
          parseDOM: [{ tag: 'img', getAttrs: (dom) => ({ src: dom.getAttribute('src') || '', alt: dom.getAttribute('alt') || '', title: dom.getAttribute('title') || '' }) }],
          toDOM: (node) => ['img', { src: node.attrs.src, alt: node.attrs.alt, title: node.attrs.title }],
        },
        text: { group: 'inline' },
      } });
      const doc = schema.node('doc', null, [schema.node('horizontal_rule')]);
      const client = {
        saveBytes: async (bytes, name) => ({ id: 'Asset1', ref: 'assets/Asset1.png', docId: 'doc-1', name: name || 'image.png', mimeType: 'image/png', size: bytes.length, createdAt: '2026-01-01T00:00:00.000Z' }),
        ensure: async () => null,
      };
      const view = new EditorView(document.getElementById('root'), {
        state: EditorState.create({ schema, doc, plugins: [imageAssetsPlugin(client, (key) => key, () => {}, (task) => { window.__pending = task; })] }),
      });
      window.__view = view;
      view.dispatch(view.state.tr.setSelection(new GapCursor(view.state.doc.resolve(0))));
      window.__startedGap = view.state.selection instanceof GapCursor;
      const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAF0lEQVR42mP+////pts+zJtu+zAwMAAAPtMGthpBSVcAAAAASUVORK5CYII='), (char) => char.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([bytes], 'inline.png', { type: 'image/png' }));
      data.setData('text/html', '<p><strong>替换</strong> <img src="https://images.example.test/inline.png" alt="图"> 完成</p>');
      data.setData('text/plain', '替换  完成');
      view.dom.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    `;
    await withBrowserPage(entry, async (page) => {
      await until(
        async () => Boolean(await page.evaluate('!!window.__pending')),
        'gap paste pending',
      );
      await page.evaluate('window.__pending.then(() => true)');
      const result = JSON.parse(
        String(
          await page.evaluate(
            "JSON.stringify({ startedGap: window.__startedGap, warnings: window.__warnings, hr: window.__view.dom.querySelectorAll('hr').length, images: window.__view.dom.querySelectorAll('img').length, text: window.__view.state.doc.textContent })",
          ),
        ),
      ) as { startedGap: boolean; warnings: string[]; hr: number; images: number; text: string };
      assert.equal(result.startedGap, true);
      assert.deepEqual(result.warnings, []);
      assert.equal(result.hr, 1);
      assert.equal(result.images, 1);
      assert.equal(result.text, '替换  完成');
    });
  },
);
test(
  'gap cursor paste cancels without writing when the gap can no longer be restored',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 30000 },
  async () => {
    const entry = `
      import { Schema } from '@milkdown/kit/prose/model';
      import { EditorState } from '@milkdown/kit/prose/state';
      import { EditorView } from '@milkdown/kit/prose/view';
      import { GapCursor } from '@milkdown/kit/prose/gapcursor';
      import { imageAssetsPlugin } from './packages/review-ui/src/editor-images.ts';
      const schema = new Schema({ nodes: {
        doc: { content: 'block+' },
        paragraph: { content: 'inline*', group: 'block', parseDOM: [{ tag: 'p' }], toDOM: () => ['p', 0] },
        horizontal_rule: { group: 'block', atom: true, selectable: true, parseDOM: [{ tag: 'hr' }], toDOM: () => ['hr'] },
        image: {
          inline: true, group: 'inline',
          attrs: { src: { default: '' }, alt: { default: '' }, title: { default: '' } },
          parseDOM: [{ tag: 'img', getAttrs: (dom) => ({ src: dom.getAttribute('src') || '', alt: dom.getAttribute('alt') || '', title: dom.getAttribute('title') || '' }) }],
          toDOM: (node) => ['img', { src: node.attrs.src, alt: node.attrs.alt, title: node.attrs.title }],
        },
        text: { group: 'inline' },
      } });
      const doc = schema.node('doc', null, [schema.node('horizontal_rule')]);
      const client = {
        saveBytes: async (bytes, name) => {
          window.__saveStarted = true;
          await new Promise((resolve) => { window.__releaseSave = resolve; });
          return { id: 'Asset1', ref: 'assets/Asset1.png', docId: 'doc-1', name: name || 'image.png', mimeType: 'image/png', size: bytes.length, createdAt: '2026-01-01T00:00:00.000Z' };
        },
        ensure: async () => null,
      };
      const view = new EditorView(document.getElementById('root'), {
        state: EditorState.create({
          schema,
          doc,
          plugins: [imageAssetsPlugin(client, (key) => key, (message) => { (window.__reported ??= []).push(message); }, (task) => { window.__pending = task; })],
        }),
      });
      window.__view = view;
      view.dispatch(view.state.tr.setSelection(new GapCursor(view.state.doc.resolve(0))));
      const bytes = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAF0lEQVR42mP+////pts+zJtu+zAwMAAAPtMGthpBSVcAAAAASUVORK5CYII='), (char) => char.charCodeAt(0));
      const data = new DataTransfer();
      data.items.add(new File([bytes], 'inline.png', { type: 'image/png' }));
      data.setData('text/html', '<p><strong>替换</strong> <img src="https://images.example.test/inline.png" alt="图"> 完成</p>');
      data.setData('text/plain', '替换  完成');
      view.dom.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
    `;
    await withBrowserPage(entry, async (page) => {
      await until(
        async () => Boolean(await page.evaluate('!!window.__saveStarted')),
        'gap save pending',
      );
      await page.evaluate(`(() => {
        const paragraph = window.__view.state.schema.nodes.paragraph.create(
          null,
          window.__view.state.schema.text('新块'),
        );
        window.__view.dispatch(window.__view.state.tr.insert(0, paragraph));
        window.__releaseSave();
        return true;
      })()`);
      await page.evaluate('window.__pending.then(() => true)');
      const result = JSON.parse(
        String(
          await page.evaluate(
            "JSON.stringify({ hr: window.__view.dom.querySelectorAll('hr').length, images: window.__view.dom.querySelectorAll('img').length, text: window.__view.state.doc.textContent, reported: window.__reported ?? [] })",
          ),
        ),
      ) as { hr: number; images: number; text: string; reported: string[] };
      assert.equal(result.text, '新块');
      assert.equal(result.hr, 1);
      assert.equal(result.images, 0);
      assert.deepEqual(result.reported, ['image.importCanceled']);
    });
  },
);
test(
  'double-clicking the gap between paragraphs keeps a valid text selection',
  { skip: !chromeBinary && 'Chromium executable missing; set CHROME_BIN', timeout: 30000 },
  async () => {
    const entry = `
      import { Schema } from '@milkdown/kit/prose/model';
      import { EditorState, TextSelection } from '@milkdown/kit/prose/state';
      import { EditorView } from '@milkdown/kit/prose/view';
      window.__warnings = [];
      console.warn = (...args) => window.__warnings.push(args.join(' '));
      document.head.insertAdjacentHTML('beforeend', '<style>.ProseMirror p { margin: 40px 0; } .ProseMirror { min-height: 300px; outline: none; }</style>');
      const schema = new Schema({ nodes: {
        doc: { content: 'block+' },
        paragraph: { content: 'inline*', group: 'block', parseDOM: [{ tag: 'p' }], toDOM: () => ['p', 0] },
        text: { group: 'inline' },
      } });
      const root = document.getElementById('root');
      const mount = document.createElement('div');
      mount.style.cssText = 'width: 600px; margin: 100px;';
      root.appendChild(mount);
      const doc = schema.node('doc', null, [
        schema.node('paragraph', null, schema.text('Alpha text here')),
        schema.node('paragraph', null, schema.text('Beta text here')),
      ]);
      const view = new EditorView(mount, { state: EditorState.create({ schema, doc }) });
      const [first, second] = view.dom.querySelectorAll('p');
      const a = first.getBoundingClientRect(), b = second.getBoundingClientRect();
      const x = a.left + 20, y = (a.bottom + b.top) / 2;
      const at = document.elementFromPoint(x, y) ?? view.dom;
      const clicked = view.posAtCoords({ left: x, top: y });
      for (const detail of [1, 2]) {
        at.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, cancelable: true, clientX: x, clientY: y, detail, button: 0, buttons: 1 }));
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true, cancelable: true, clientX: x, clientY: y, detail, button: 0 }));
      }
      const selection = view.state.selection;
      window.__result = {
        warnings: window.__warnings,
        textSelection: selection instanceof TextSelection,
        fromInline: selection.$from.parent.inlineContent,
        toInline: selection.$head.parent.inlineContent,
        clickedParent: clicked ? view.state.doc.resolve(clicked.pos).parent.type.name : 'missing',
        selectionParent: selection.$from.parent.type.name,
      };
    `;
    await withBrowserPage(entry, async (page) => {
      await until(
        async () => Boolean(await page.evaluate('window.__result')),
        'double click result',
      );
      const result = JSON.parse(
        String(await page.evaluate('JSON.stringify(window.__result)')),
      ) as GapDoubleClickResult;
      assert.equal(result.clickedParent, 'doc', 'the gap click must resolve between textblocks');
      assert.deepEqual(result.warnings, []);
      assert.equal(result.textSelection, true);
      assert.equal(result.fromInline, true);
      assert.equal(result.toInline, true);
      assert.equal(result.selectionParent, 'paragraph');
    });
  },
);
