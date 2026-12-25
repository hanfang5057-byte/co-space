import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Schema } from '@milkdown/kit/prose/model';
import { TextSelection } from '@milkdown/kit/prose/state';
import { textSelectionAt } from '../packages/review-ui/src/editor-selection.ts';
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
