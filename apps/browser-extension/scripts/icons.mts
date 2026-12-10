/**
 * Deterministic icon generation for the browser extension.
 *
 * `assets/cospace-icon.svg` is the single brand master: the site, the DSH
 * plugin and this extension all render the same mark. Chrome additionally
 * needs rasters for the extensions page, the store listing and the action
 * button.
 *
 * Resampling the 128 px artwork down to 16 px is what made the toolbar icon
 * unreadable: the rings' 12/128 stroke becomes a 1.5 px line that antialiases
 * into a smear, leaving no solid pixel anywhere in the mark. So every target
 * size is rasterised from the vector geometry instead, with its own stroke
 * weight for small sizes, and antialiased by supersampling.
 *
 * Output is byte-deterministic, which lets a test verify that the committed
 * PNGs still match the master instead of drifting.
 *
 * Only the primitives the master actually uses are supported: `rect`,
 * `circle`, and `path` containing `M` plus an elliptical `a`/`A` arc. Anything
 * else throws rather than silently producing a wrong icon.
 */
import { deflateSync } from 'node:zlib';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Opaque 8-bit colour, as used by every shape in the master. */
interface Rgb {
  readonly r: number;
  readonly g: number;
  readonly b: number;
}

/**
 * One stroked path in rasterisation-ready form: a circular arc with a stroke
 * width. A full circle is an arc that sweeps a whole turn and has no caps.
 */
interface ArcStroke {
  readonly centerX: number;
  readonly centerY: number;
  readonly radius: number;
  /** Start angle in radians, measured with `atan2` (y grows downwards). */
  readonly startAngle: number;
  /** Signed sweep in radians; negative values run clockwise on screen. */
  readonly sweep: number;
  readonly strokeWidth: number;
  readonly roundCaps: boolean;
  readonly color: Rgb;
}

/** One drawable layer, in document order (later layers paint over earlier ones). */
type Layer =
  | { readonly kind: 'rect'; readonly width: number; readonly height: number; readonly color: Rgb }
  | { readonly kind: 'stroke'; readonly stroke: ArcStroke };

/** Sizes Chrome asks for: tab strip, toolbar at common zoom levels, store. */
export const ICON_SIZES = [16, 24, 32, 48, 128] as const;

/** The master SVG's grid; every coordinate below is in these units. */
const MASTER_UNITS = 128;

/** Corner radius in master units, matching the shipped artwork. */
const CORNER_RADIUS = 16;

/**
 * Small sizes need a heavier stroke than a straight scale would give.
 *
 * At 16 px the mathematical stroke is 1.5 px, which antialiases across four
 * rows and leaves the ring hollow blurred into the background. Boosting it to
 * roughly 2 px per wall keeps a visible opening inside each ring while the
 * two rings stay separate.
 */
const SMALL_SIZE_BOOST = 1.34;
const SMALL_SIZE_LIMIT = 32;

/** Supersampling grid per axis; 6 x 6 keeps edges smooth without much cost. */
const SUBSAMPLES = 6;

const TAU = Math.PI * 2;

function parseHexColor(value: string): Rgb {
  const match = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(value.trim());
  const hex = match?.[1];
  if (!hex) {
    throw new Error(`Unsupported colour in the brand master: ${value}`);
  }
  // Accept shorthand (#fff) as well as full form (#2448c5).
  const full =
    hex.length === 3
      ? hex
          .split('')
          .map((digit) => digit + digit)
          .join('')
      : hex;
  return {
    r: Number.parseInt(full.slice(0, 2), 16),
    g: Number.parseInt(full.slice(2, 4), 16),
    b: Number.parseInt(full.slice(4, 6), 16),
  };
}

/** Read a required numeric attribute, ignoring a missing value loudly. */
function numberAttribute(attributes: string, name: string): number {
  const match = new RegExp(`\\b${name}="(-?[0-9.]+)"`).exec(attributes);
  const raw = match?.[1];
  if (raw === undefined) {
    throw new Error(`Brand master is missing the ${name} attribute: ${attributes}`);
  }
  return Number.parseFloat(raw);
}

function stringAttribute(attributes: string, name: string): string | undefined {
  return new RegExp(`\\b${name}="([^"]*)"`).exec(attributes)?.[1];
}

/** Numbers in a `d` attribute; the master only uses absolute-friendly syntax. */
function pathNumbers(data: string): number[] {
  return (data.match(/-?[0-9]*\.?[0-9]+/g) ?? []).map((token) => Number.parseFloat(token));
}

/**
 * Convert an SVG endpoint-parameterised arc into centre form (SVG 1.1 F.6.5).
 *
 * The master's "C" is a 267 degree arc, not a half circle, so the centre is
 * derived from the chord geometry rather than assumed to sit on the chord.
 */
function arcFromEndpoints(
  startX: number,
  startY: number,
  radiusX: number,
  radiusY: number,
  rotation: number,
  largeArc: boolean,
  sweep: boolean,
  endX: number,
  endY: number,
): { centerX: number; centerY: number; startAngle: number; sweepAngle: number } {
  const phi = (rotation * Math.PI) / 180;
  const cosPhi = Math.cos(phi);
  const sinPhi = Math.sin(phi);
  const halfDx = (startX - endX) / 2;
  const halfDy = (startY - endY) / 2;
  const x1p = cosPhi * halfDx + sinPhi * halfDy;
  const y1p = -sinPhi * halfDx + cosPhi * halfDy;

  let rx = Math.abs(radiusX);
  let ry = Math.abs(radiusY);
  const lambda = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lambda > 1) {
    const scale = Math.sqrt(lambda);
    rx *= scale;
    ry *= scale;
  }

  const numerator = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
  const denominator = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  const sign = largeArc === sweep ? -1 : 1;
  const coefficient = sign * Math.sqrt(Math.max(0, numerator / denominator));
  const centerXp = (coefficient * rx * y1p) / ry;
  const centerYp = (-coefficient * ry * x1p) / rx;
  const centerX = cosPhi * centerXp - sinPhi * centerYp + (startX + endX) / 2;
  const centerY = sinPhi * centerXp + cosPhi * centerYp + (startY + endY) / 2;

  const startAngle = Math.atan2((startY - centerY) / ry, (startX - centerX) / rx);
  const endAngle = Math.atan2((endY - centerY) / ry, (endX - centerX) / rx);
  let sweepAngle = endAngle - startAngle;
  if (sweep && sweepAngle < 0) {
    sweepAngle += TAU;
  } else if (!sweep && sweepAngle > 0) {
    sweepAngle -= TAU;
  }
  return { centerX, centerY, startAngle, sweepAngle };
}

/** Parse the master SVG into painter-ordered layers. */
export function parseMaster(svg: string): Layer[] {
  const layers: Layer[] = [];

  const rect = /<rect\b([^>]*)\/?>/.exec(svg)?.[1];
  if (rect) {
    layers.push({
      kind: 'rect',
      width: numberAttribute(rect, 'width'),
      height: numberAttribute(rect, 'height'),
      color: parseHexColor(stringAttribute(rect, 'fill') ?? ''),
    });
  }

  // The master wraps the mark in one translate(); capture it once.
  const translate = /translate\(\s*(-?[0-9.]+)[ ,]+(-?[0-9.]+)\s*\)/.exec(svg);
  const offsetX = translate?.[1] === undefined ? 0 : Number.parseFloat(translate[1]);
  const offsetY = translate?.[2] === undefined ? 0 : Number.parseFloat(translate[2]);

  const pathTag = /<path\b([^>]*)\/?>/.exec(svg)?.[1];
  const circleTag = /<circle\b([^>]*)\/?>/.exec(svg)?.[1];
  if (!pathTag && !circleTag) {
    throw new Error('Brand master has no mark: expected a <path> or <circle>.');
  }

  if (pathTag) {
    const data = stringAttribute(pathTag, 'd') ?? '';
    if (!/\bM\s*-?[0-9.]+[ ,]+-?[0-9.]+/.test(data) || !/[aA]\s*-?[0-9.]/.test(data)) {
      throw new Error(`Brand master path is not an M plus arc: ${data}`);
    }
    const numbers = pathNumbers(data);
    const [startX, startY, radiusX, radiusY, rotation, largeArc, sweep, deltaX, deltaY] = numbers;
    if (
      startX === undefined ||
      startY === undefined ||
      radiusX === undefined ||
      radiusY === undefined ||
      rotation === undefined ||
      largeArc === undefined ||
      sweep === undefined ||
      deltaX === undefined ||
      deltaY === undefined
    ) {
      throw new Error(`Brand master path is missing arc parameters: ${data}`);
    }
    const fromX = startX + offsetX;
    const fromY = startY + offsetY;
    const toX = fromX + deltaX;
    const toY = fromY + deltaY;
    const arc = arcFromEndpoints(
      fromX,
      fromY,
      radiusX,
      radiusY,
      rotation,
      largeArc !== 0,
      sweep !== 0,
      toX,
      toY,
    );
    layers.push({
      kind: 'stroke',
      stroke: {
        centerX: arc.centerX,
        centerY: arc.centerY,
        radius: (radiusX + radiusY) / 2,
        startAngle: arc.startAngle,
        sweep: arc.sweepAngle,
        strokeWidth: numberAttribute(pathTag, 'stroke-width'),
        roundCaps: stringAttribute(pathTag, 'stroke-linecap') === 'round',
        color: parseHexColor(stringAttribute(pathTag, 'stroke') ?? ''),
      },
    });
  }

  if (circleTag) {
    layers.push({
      kind: 'stroke',
      stroke: {
        centerX: numberAttribute(circleTag, 'cx') + offsetX,
        centerY: numberAttribute(circleTag, 'cy') + offsetY,
        radius: numberAttribute(circleTag, 'r'),
        startAngle: 0,
        sweep: TAU,
        strokeWidth: numberAttribute(circleTag, 'stroke-width'),
        roundCaps: false,
        color: parseHexColor(stringAttribute(circleTag, 'stroke') ?? ''),
      },
    });
  }

  return layers;
}

/**
 * Whether a point falls inside the rounded-square icon tile.
 *
 * Coordinates are always master units (0..128), so the tile is fixed.
 */
function insideTile(x: number, y: number, radius: number): boolean {
  if (x < 0 || y < 0 || x > MASTER_UNITS || y > MASTER_UNITS) {
    return false;
  }
  const limit = Math.min(radius, MASTER_UNITS / 2);
  const nearestX = Math.min(Math.max(x, limit), MASTER_UNITS - limit);
  const nearestY = Math.min(Math.max(y, limit), MASTER_UNITS - limit);
  const dx = x - nearestX;
  const dy = y - nearestY;
  return dx * dx + dy * dy <= limit * limit;
}

/** Whether a point falls on the stroked annulus segment (including caps). */
function onStroke(x: number, y: number, stroke: ArcStroke): boolean {
  const dx = x - stroke.centerX;
  const dy = y - stroke.centerY;
  const distance = Math.hypot(dx, dy);
  const half = stroke.strokeWidth / 2;

  if (Math.abs(distance - stroke.radius) <= half) {
    if (Math.abs(stroke.sweep) >= TAU - 1e-9) {
      return true;
    }
    // Distance travelled along the arc from the start angle, in the sweep direction.
    const angle = Math.atan2(dy, dx);
    const direction = Math.sign(stroke.sweep) || 1;
    let travelled = (angle - stroke.startAngle) * direction;
    travelled = ((travelled % TAU) + TAU) % TAU;
    if (travelled <= Math.abs(stroke.sweep)) {
      return true;
    }
  }

  if (!stroke.roundCaps) {
    return false;
  }
  // Round caps add a half-disc past each end of the arc.
  for (const endAngle of [stroke.startAngle, stroke.startAngle + stroke.sweep]) {
    const capX = stroke.centerX + Math.cos(endAngle) * stroke.radius;
    const capY = stroke.centerY + Math.sin(endAngle) * stroke.radius;
    if (Math.hypot(x - capX, y - capY) <= half) {
      return true;
    }
  }
  return false;
}

/**
 * Rasterise the master at one pixel size.
 *
 * The result is a straight RGBA buffer: opaque where the tile covers the
 * pixel centre samples, transparent in the rounded-off corners.
 */
export function rasterize(layers: readonly Layer[], size: number): Uint8Array {
  const boost = size <= SMALL_SIZE_LIMIT ? SMALL_SIZE_BOOST : 1;
  // Work in master units so the geometry never has to be rescaled per sample.
  const unitsPerPixel = MASTER_UNITS / size;
  // Strokes are widened once, up front, rather than per sample.
  const prepared = layers.map((layer): Layer =>
    layer.kind === 'rect' || boost === 1
      ? layer
      : {
          kind: 'stroke',
          stroke: { ...layer.stroke, strokeWidth: layer.stroke.strokeWidth * boost },
        },
  );
  const pixels = new Uint8Array(size * size * 4);
  const samplesPerPixel = SUBSAMPLES * SUBSAMPLES;

  for (let pixelY = 0; pixelY < size; pixelY += 1) {
    for (let pixelX = 0; pixelX < size; pixelX += 1) {
      let hits = 0;
      let red = 0;
      let green = 0;
      let blue = 0;

      for (let sampleY = 0; sampleY < SUBSAMPLES; sampleY += 1) {
        for (let sampleX = 0; sampleX < SUBSAMPLES; sampleX += 1) {
          const x = (pixelX + (sampleX + 0.5) / SUBSAMPLES) * unitsPerPixel;
          const y = (pixelY + (sampleY + 0.5) / SUBSAMPLES) * unitsPerPixel;

          // Painter's algorithm: the last matching layer wins.
          let paint: Rgb | undefined;
          for (const layer of prepared) {
            if (layer.kind === 'rect') {
              if (insideTile(x, y, CORNER_RADIUS)) {
                paint = layer.color;
              }
              continue;
            }
            if (onStroke(x, y, layer.stroke)) {
              paint = layer.stroke.color;
            }
          }

          if (paint) {
            hits += 1;
            red += paint.r;
            green += paint.g;
            blue += paint.b;
          }
        }
      }

      const offset = (pixelY * size + pixelX) * 4;
      if (hits > 0) {
        pixels[offset] = Math.round(red / hits);
        pixels[offset + 1] = Math.round(green / hits);
        pixels[offset + 2] = Math.round(blue / hits);
        pixels[offset + 3] = Math.round((hits / samplesPerPixel) * 255);
      }
    }
  }

  return pixels;
}

const CRC_TABLE = Array.from({ length: 256 }, (_unused, index) => {
  let value = index;
  for (let bit = 0; bit < 8; bit += 1) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  return value >>> 0;
});

function crc32(buffer: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typed = Buffer.concat([Buffer.from(type, 'ascii'), Buffer.from(data)]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed), 0);
  return Buffer.concat([length, typed, crc]);
}

/** Encode an RGBA buffer as a PNG (colour type 6, no interlacing). */
export function encodePng(size: number, rgba: Uint8Array): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // truecolour with alpha
  header[10] = 0; // deflate
  header[11] = 0; // adaptive filtering
  header[12] = 0; // no interlace

  // Filter type 0 (None) per scanline keeps the encoder trivial and stable.
  const stride = size * 4;
  const raw = Buffer.alloc((stride + 1) * size);
  for (let row = 0; row < size; row += 1) {
    raw[row * (stride + 1)] = 0;
    Buffer.from(rgba.buffer, rgba.byteOffset + row * stride, stride).copy(
      raw,
      row * (stride + 1) + 1,
    );
  }

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw, { level: 9 })),
    pngChunk('IEND', new Uint8Array(0)),
  ]);
}

/** Build every icon size from the master SVG text. */
export function generateIcons(svg: string): Map<(typeof ICON_SIZES)[number], Buffer> {
  const layers = parseMaster(svg);
  const icons = new Map<(typeof ICON_SIZES)[number], Buffer>();
  for (const size of ICON_SIZES) {
    icons.set(size, encodePng(size, rasterize(layers, size)));
  }
  return icons;
}

/** Path of the brand master, resolved from this file's location. */
export function masterPath(): string {
  return path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    '../../..',
    'assets',
    'cospace-icon.svg',
  );
}

/** Read the master and render every icon size. */
export async function buildIcons(): Promise<Map<(typeof ICON_SIZES)[number], Buffer>> {
  return generateIcons(await readFile(masterPath(), 'utf8'));
}

/** Write the generated icons into a directory, creating it when needed. */
export async function writeIcons(directory: string): Promise<void> {
  const icons = await buildIcons();
  await mkdir(directory, { recursive: true });
  for (const [size, buffer] of icons) {
    await writeFile(path.join(directory, `icon${size}.png`), buffer);
  }
}

// `node scripts/icons.mts` refreshes the committed icons next to the manifest.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const target = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'icons');
  await writeIcons(target);
  process.stdout.write(`Wrote ${ICON_SIZES.length} icons to ${target}\n`);
}
