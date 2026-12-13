import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
