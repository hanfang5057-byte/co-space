import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import en from '../packages/locales/review/en.json' with { type: 'json' };
import zh from '../packages/locales/review/zh.json' with { type: 'json' };

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const source = (relative: string) => readFile(path.join(root, relative), 'utf8');
const chineseReviewCatalog: Record<string, string> = zh;
const [app, sidebar, documentView, controls, preferences, reviewSurface] = await Promise.all([
  source('packages/review-ui/src/SpaceApp.tsx'),
  source('packages/review-ui/src/SpaceSidebar.tsx'),
  source('packages/review-ui/src/SpaceDocumentView.tsx'),
  source('packages/review-ui/src/ReviewControls.tsx'),
  source('packages/review-ui/src/DocumentPreferences.tsx'),
  source('packages/review-ui/src/SpaceReviewSurface.tsx'),
]);

test('both review surfaces render the one shared header', () => {
  // The page and the Sidebar tab review the same document. A hand-rolled header
  // on either side is what let the two toolbars drift apart before.
  assert.match(app, /<SpaceDocumentView\s+review=/);
  assert.match(sidebar, /<SpaceDocumentView\s+surface="sidebar"/);
  assert.match(documentView, /<SpaceSurfaceHeader\s+surface=\{surface\}/);

  // The shells live in the shared component only.
  assert.match(
    controls,
    /className=\{sidebar \? 'space-sidebar-toolbar' : 'space-top space-preview-top'\}/,
  );
  assert.doesNotMatch(app, /<header className="space-top space-preview-top">/);
  assert.doesNotMatch(sidebar, /<header className="space-sidebar-toolbar">/);
});

test('the shared header keeps the controls a document review needs', () => {
  // Both surfaces render zoom, the one send action and the review/edit mode
  // switch; only the back control stays page-only. The header carries no
  // document-scoped pending count: the panel and the home list already name it,
  // so the seat would only crowd the controls.
  const header = controls.slice(controls.indexOf('export function SpaceSurfaceHeader'));
  assert.doesNotMatch(header, /space-pending-chip/);
  // The save state has no seat of its own: it rides on the switch thumb. The
  // footer status bar belongs to the document surface (word count), not the
  // shared header.
  assert.doesNotMatch([app, documentView, controls].join('\n'), /space-doc-status/);
  assert.match(reviewSurface, /space-doc-status/);
  assert.match(header, /ReviewZoomControls/);
  assert.match(header, /ReviewSendButton/);
  assert.match(header, /compact=\{sidebar\}/);
  assert.match(header, /\{leading && <div className="space-preview-brand">\{leading\}<\/div>\}/);
  assert.match(header, /space-toolbar-group is-view/);

  // The Sidebar still passes a tools menu, so export and the Agent handoff are
  // reachable without leaving the conversation.
  assert.match(documentView, /<ReviewToolsMenu/);
  assert.match(documentView, /onOpenPage=/);
  assert.match(documentView, /<SpaceAgentPromptDialog/);

  // Document preferences are document actions too, so they are reachable from
  // the compact menu; the review/edit switch is shared by both surfaces
  // through the one ModeSwitch component.
  assert.match(documentView, /onPreferences=/);
  assert.match(documentView, /<SpaceDocumentPreferencesDialog/);
  assert.match(documentView, /<ModeSwitch/);
});

test('the shared header seats the mode switch first and the overflow menu last', () => {
  // The mode switch leads because its thumb also answers "is what I see saved?";
  // the kebab is the conventional trailing "more actions" trigger.
  const header = controls.slice(controls.indexOf('export function SpaceSurfaceHeader'));
  const seats = [
    header.indexOf('{viewTools'),
    header.indexOf('<ReviewSendButton'),
    header.indexOf('{tools}'),
  ];
  assert.ok(seats.every((seat) => seat >= 0));
  assert.deepEqual(
    [...seats].sort((left, right) => left - right),
    seats,
  );
});

test('the review/edit control is one switch that names the current mode', () => {
  // One switch gives the mode a single target and a fixed width; the track shows
  // the current mode as small text, so the old two-button pair must stay gone.
  const block = controls.slice(
    controls.indexOf('export function ModeSwitch'),
    controls.indexOf('export function ReviewSendButton'),
  );
  assert.match(block, /role="switch"/);
  assert.match(block, /aria-checked=\{editing\}/);
  assert.match(block, /space-mode-switch-label/);
  assert.match(
    block,
    /const mode\s*=\s*editing\s*\?\s*t\('edit\.editMode'\)\s*:\s*t\('edit\.reviewMode'\)/,
  );
  assert.doesNotMatch(block, /aria-pressed/);
});

test('document preferences run through one shared controller', () => {
  // Both surfaces open, edit and save the same preference text; a second save
  // path is what would let a Sidebar edit and a page edit disagree on version.
  assert.match(
    documentView,
    /const preferences = useDocumentPreferences\(\{ docId, adapter, t \}\)/,
  );
  assert.match(documentView, /preferences\.openPreferences\('document'\)/);
  assert.doesNotMatch(sidebar, /useDocumentPreferences/);

  // The single write path lives with the shared preferences controller.
  assert.equal((preferences.match(/saveInstructions/g) || []).length, 1);
  assert.equal((sidebar.match(/saveInstructions/g) || []).length, 0);
  assert.doesNotMatch([app, documentView, preferences].join('\n'), /saveCollaboration/);
});

test('the shared header copy is localized in both dictionaries', () => {
  assert.equal(zh['toolbar.openPage'], '在页面中打开');
  assert.equal(en['toolbar.openPage'], 'Open in page');
});

test('the switch thumb reports the save state, in sight and to a screen reader', () => {
  // The thumb is 22px of header real estate, so the state rides there as one icon
  // and the header keeps a single seat for mode and save state together.
  const block = controls.slice(
    controls.indexOf('const saveStateIcons'),
    controls.indexOf('export function ReviewSendButton'),
  );
  assert.match(
    block,
    /readonly:\s*Lock,\s*editing:\s*Pencil,\s*unsaved:\s*Pencil,\s*saving:\s*LoaderCircle,\s*saved:\s*Check,\s*error:\s*CircleAlert/,
  );
  assert.match(block, /space-mode-switch-knob is-\$\{state\}/);
  assert.match(block, /aria-label=\{\`\$\{t\('edit\.switchLabel'\)\}，\$\{status\}\`\}/);
  // The state also stays a live region, so a save outcome is announced once.
  assert.match(block, /space-visually-hidden" role="status"/);

  // Every reported state has a dictionary entry for the icon's tooltip and label.
  for (const key of [
    'status.readonly',
    'status.editing',
    'edit.unsaved',
    'edit.saving',
    'edit.saved',
    'edit.autoSaveFailedShort',
  ]) {
    assert.ok(
      typeof chineseReviewCatalog[key] === 'string' && chineseReviewCatalog[key]!.length > 0,
      `${key} is missing from the Chinese dictionary`,
    );
  }
});
