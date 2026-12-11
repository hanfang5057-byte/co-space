import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import {
  ICON_SIZES,
  buildIcons,
  masterPath,
  parseMaster,
  rasterize,
} from '../apps/browser-extension/scripts/icons.mts';

const extensionRoot = new URL('../apps/browser-extension/', import.meta.url);

/** Read a PNG's pixel dimensions straight from its IHDR chunk. */
function pngSize(buffer: Buffer): {
  width: number;
  height: number;
  bitDepth: number;
  colorType: number;
} {
  assert.deepEqual([...buffer.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return {
    width: buffer.readUInt32BE(16),
    height: buffer.readUInt32BE(20),
    bitDepth: buffer[24] ?? 0,
    colorType: buffer[25] ?? 0,
  };
}

test('the committed icons are exactly what the brand master renders', async () => {
  // The toolbar icon used to be a hand-exported raster that drifted from the
  // master and blurred at 16 px. Regenerating must reproduce the committed
  // bytes, otherwise the drift is back.
  const generated = await buildIcons();
  for (const size of ICON_SIZES) {
    const expected = generated.get(size);
    assert.ok(expected, `missing generated icon at ${size}px`);
    const committed = await readFile(new URL(`icons/icon${size}.png`, extensionRoot));
    assert.deepEqual(
      committed,
      expected,
      `icons/icon${size}.png no longer matches the master; run npm run icons --prefix apps/browser-extension`,
    );
  }
});

test('every generated icon is a full-colour PNG of the requested size', async () => {
  const generated = await buildIcons();
  for (const size of ICON_SIZES) {
    const buffer = generated.get(size);
    assert.ok(buffer);
    const header = pngSize(buffer);
    assert.equal(header.width, size);
    assert.equal(header.height, size);
    // 8-bit truecolour with alpha, not a quantised palette: palette output was
    // one of the things that muddied the small sizes.
    assert.equal(header.bitDepth, 8);
    assert.equal(header.colorType, 6);
  }
});

test('the manifest ships every icon it declares', async () => {
  const manifest: unknown = JSON.parse(
    await readFile(new URL('manifest.json', extensionRoot), 'utf8'),
  );
  assert.ok(manifest !== null && typeof manifest === 'object');
  const { icons, action } = manifest as {
    icons?: Record<string, string>;
    action?: { default_icon?: Record<string, string> };
  };
  // The action button falls back to these until the popup paints bridge state,
  // so a missing default_icon would silently drop the mark back to a blurry
  // upscale of whatever Chrome picks.
  assert.ok(action?.default_icon, 'the action needs default_icon entries');
  const declared = new Set([...Object.values(icons ?? {}), ...Object.values(action.default_icon)]);
  for (const path of declared) {
    const buffer = await readFile(new URL(path, extensionRoot));
    pngSize(buffer);
  }
  for (const size of ICON_SIZES) {
    assert.ok(declared.has(`icons/icon${size}.png`), `manifest does not ship icon${size}.png`);
  }
});

test('the master arc is the 267 degree C, not a half circle', async () => {
  // The geometry comes from the SVG endpoint form, where the centre is derived
  // from the chord; assuming the centre sits on the chord would draw a half
  // circle and change the mark. These numbers are `assets/cospace-icon.svg`
  // after its translate(3 0).
  const layers = parseMaster(await readFile(masterPath(), 'utf8'));
  const strokes = layers.flatMap((layer) => (layer.kind === 'stroke' ? [layer.stroke] : []));
  const [openRing, closedRing] = strokes;
  assert.ok(openRing, 'expected the white C ring');
  assert.ok(closedRing, 'expected the cyan O ring');

  assert.equal(openRing.centerX, 47);
  assert.equal(openRing.centerY, 64);
  assert.equal(openRing.radius, 29);
  assert.equal(openRing.strokeWidth, 12);
  assert.equal(openRing.roundCaps, true);
  assert.ok(
    Math.abs((openRing.sweep * 180) / Math.PI + 267.2) < 0.1,
    `expected a 267 degree arc, got ${(openRing.sweep * 180) / Math.PI} degrees`,
  );

  assert.equal(closedRing.centerX, 85);
  assert.equal(closedRing.centerY, 64);
  assert.equal(closedRing.radius, 23);
});

test('the 16 px icon keeps solid pixels instead of only antialiased mush', async () => {
  // The reported bug: at 16 px a straight downscale left the rings as a
  // gradient with no solid pixel anywhere, so the toolbar mark read as a blur.
  const layers = parseMaster(await readFile(masterPath(), 'utf8'));
  const pixels = rasterize(layers, 16);
  let solidWhite = 0;
  let solidCyan = 0;
  for (let index = 0; index < pixels.length; index += 4) {
    if (pixels[index + 3] !== 255) continue;
    if (pixels[index] === 255 && pixels[index + 1] === 255 && pixels[index + 2] === 255) {
      solidWhite += 1;
    }
    if (pixels[index] === 143 && pixels[index + 1] === 232 && pixels[index + 2] === 223) {
      solidCyan += 1;
    }
  }
  assert.ok(solidWhite >= 8, `expected solid white ring pixels, found ${solidWhite}`);
  assert.ok(solidCyan >= 8, `expected solid cyan ring pixels, found ${solidCyan}`);
});
