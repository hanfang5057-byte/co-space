import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { hoverPreviewPosition } from '../packages/review-ui/src/hover-preview.ts';

const viewport = { viewportWidth: 1000, viewportHeight: 800 };
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const css = await readFile(path.join(root, 'packages/review-ui/src/space.css'), 'utf8');
const narrow = css
  .slice(
    css.indexOf('@container space-app (max-width: 1101px)'),
    css.indexOf('@keyframes space-hover-preview-in'),
  )
  .replace(/\s+/g, ' ');

test('preview sits below and right of the pointer with the measured card size', () => {
  const position = hoverPreviewPosition({
    pointerX: 400,
    pointerY: 300,
    width: 300,
    height: 98,
    ...viewport,
  });
  assert.deepEqual(
    { left: position.left, top: position.top, width: position.width, height: position.height },
    { left: 414, top: 314, width: 300, height: 98 },
  );
});

test('preview flips above the pointer when the card does not fit below', () => {
  const position = hoverPreviewPosition({
    pointerX: 400,
    pointerY: 700,
    width: 300,
    height: 200,
    ...viewport,
  });
  assert.equal(position.top, 486);
  assert.equal(position.left, 414);
});

test('preview stays inside the viewport near the right edge', () => {
  const position = hoverPreviewPosition({
    pointerX: 990,
    pointerY: 300,
    width: 300,
    height: 98,
    ...viewport,
  });
  assert.equal(position.left, 676);
});

test('preview clamps to the gutter when neither side fits', () => {
  const position = hoverPreviewPosition({
    pointerX: 480,
    pointerY: 380,
    width: 990,
    height: 790,
    viewportWidth: 1000,
    viewportHeight: 800,
  });
  assert.deepEqual({ left: position.left, top: position.top }, { left: 12, top: 12 });
  assert.equal(position.width, 976);
  assert.equal(position.height, 776);
});

test('preview falls back to a readable card size when the card was not measured', () => {
  const position = hoverPreviewPosition({
    pointerX: 400,
    pointerY: 300,
    width: 0,
    height: 0,
    ...viewport,
  });
  assert.deepEqual({ width: position.width, height: position.height }, { width: 300, height: 180 });
  assert.deepEqual({ left: position.left, top: position.top }, { left: 414, top: 314 });
});

test('the hidden rail card is laid out with the geometry the preview paints', () => {
  // The preview measures this card before adding `.is-hover-preview`; without
  // the preview width/height cap it reports a zero-width, very tall box and the
  // card is clamped to the top of the viewport.
  assert.match(
    narrow,
    /\.space-app \.space-comment-rail \.space-annotation-balloon \{ visibility:hidden !important; pointer-events:none; inline-size:min\(300px, calc\(100vw - 24px\)\); max-block-size:min\(55vh, 420px\); overflow:auto; \}/,
  );
});

test('the preview counters the stage zoom so its coordinates stay viewport pixels', () => {
  assert.match(
    narrow,
    /\.space-app \.space-annotation-balloon\.is-hover-preview \{[^}]*zoom: var\(--preview-zoom, 1\)/,
  );
});
