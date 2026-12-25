/**
 * Host-neutral image asset contract: validation, codecs, and persistence shapes.
 *
 * The UI, hosts, and storage port all use these rules. There is deliberately
 * no DOM or Node runtime dependency here so every host validates the same
 * bytes at the contract boundary.
 */

export const MAX_IMAGE_ASSET_BYTES = 10 * 1024 * 1024;
export const IMAGE_ASSET_MIME_TYPES = [
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
] as const;
export type ImageAssetMimeType = (typeof IMAGE_ASSET_MIME_TYPES)[number];

const extensionByMime: Record<ImageAssetMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};
const mimeByExtension: Record<string, ImageAssetMimeType> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};
const ASSET_REFERENCE_PATTERN = /^assets\/([0-9A-Za-z]{16})\.(png|jpe?g|webp|gif)$/;
const ASSET_ID_PATTERN = /^[0-9A-Za-z]{16}$/;

/** One immutable image resource as it is persisted in the profile. */
export interface StoredImageAsset {
  id: string;
  docId: string | null;
  name: string;
  mimeType: ImageAssetMimeType;
  size: number;
  createdAt: string;
  base64: string;
}

/** Public asset information safe to carry over the Review API. */
export interface ImageAssetInfo {
  id: string;
  docId: string | null;
  name: string;
  mimeType: ImageAssetMimeType;
  size: number;
  createdAt: string;
  ref: string;
}

/** Asset information plus the original base64 payload used for bytes transfer. */
export interface ImageAssetData extends ImageAssetInfo {
  base64: string;
}

/** Persistence port implemented by each host storage adapter. */
export interface ImageAssetStorage {
  putAsset(asset: StoredImageAsset): void | Promise<void>;
  getAsset(id: string): StoredImageAsset | null | Promise<StoredImageAsset | null>;
  listAssets(): StoredImageAsset[] | Promise<StoredImageAsset[]>;
  deleteAssets(ids: string[]): void | Promise<void>;
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8);
}

function readU16BE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readU24LE(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16);
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) * 0x1000000 +
      ((bytes[offset + 1] ?? 0) << 16) +
      ((bytes[offset + 2] ?? 0) << 8) +
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function readU32LE(bytes: Uint8Array, offset: number): number {
  return (
    ((bytes[offset] ?? 0) |
      ((bytes[offset + 1] ?? 0) << 8) |
      ((bytes[offset + 2] ?? 0) << 16) |
      ((bytes[offset + 3] ?? 0) << 24)) >>>
    0
  );
}

function asciiAt(bytes: Uint8Array, offset: number, text: string): boolean {
  for (let index = 0; index < text.length; index += 1)
    if (bytes[offset + index] !== text.charCodeAt(index)) return false;
  return true;
}

function crc32(bytes: Uint8Array, start = 0, end = bytes.length): number {
  let crc = 0xffffffff;
  for (let index = start; index < end; index += 1) {
    crc ^= bytes[index] ?? 0;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function isPng(bytes: Uint8Array): boolean {
  if (bytes.length < 57 || !asciiAt(bytes, 0, '\x89PNG\r\n\x1a\n')) return false;
  let position = 8;
  let sawHeader = false;
  let sawData = false;
  while (position + 12 <= bytes.length) {
    const size = readU32BE(bytes, position);
    if (size > bytes.length - position - 12) return false;
    const end = position + 8 + size;
    if (readU32BE(bytes, end) !== crc32(bytes, position + 4, end)) return false;
    if (asciiAt(bytes, position + 4, 'IHDR')) {
      if (
        sawHeader ||
        size !== 13 ||
        readU32BE(bytes, position + 8) === 0 ||
        readU32BE(bytes, position + 12) === 0
      )
        return false;
      sawHeader = true;
    } else if (asciiAt(bytes, position + 4, 'IDAT')) {
      if (!sawHeader) return false;
      sawData = true;
    } else if (asciiAt(bytes, position + 4, 'IEND')) {
      return size === 0 && sawData && end + 4 === bytes.length;
    } else if (!sawHeader) {
      return false;
    }
    position = end + 4;
  }
  return false;
}

function isGif(bytes: Uint8Array): boolean {
  if (bytes.length < 13 || !(asciiAt(bytes, 0, 'GIF87a') || asciiAt(bytes, 0, 'GIF89a')))
    return false;
  if (readU16LE(bytes, 6) === 0 || readU16LE(bytes, 8) === 0) return false;
  const flags = bytes[10] ?? 0;
  let position = 13;
  if ((flags & 0x80) !== 0) position += 3 * (1 << ((flags & 7) + 1));
  let images = 0;
  while (position < bytes.length) {
    const block = bytes[position++]!;
    if (block === 0x3b) return images > 0 && position === bytes.length;
    if (block === 0x21) {
      if (position >= bytes.length) return false;
      position += 1;
      let ended = false;
      while (position < bytes.length) {
        const size = bytes[position++]!;
        if (size === 0) {
          ended = true;
          break;
        }
        if (position + size > bytes.length) return false;
        position += size;
      }
      if (!ended) return false;
      continue;
    }
    if (block !== 0x2c || position + 9 > bytes.length) return false;
    if (readU16LE(bytes, position + 4) === 0 || readU16LE(bytes, position + 6) === 0) return false;
    const imageFlags = bytes[position + 8] ?? 0;
    position += 9;
    if ((imageFlags & 0x80) !== 0) position += 3 * (1 << ((imageFlags & 7) + 1));
    if (position >= bytes.length) return false;
    const minimumCodeSize = bytes[position++]!;
    if (minimumCodeSize < 2 || minimumCodeSize > 16) return false;
    let ended = false;
    while (position < bytes.length) {
      const size = bytes[position++]!;
      if (size === 0) {
        ended = true;
        break;
      }
      if (position + size > bytes.length) return false;
      position += size;
    }
    if (!ended) return false;
    images += 1;
  }
  return false;
}

function isJpeg(bytes: Uint8Array): boolean {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return false;
  let position = 2;
  let sawFrame = false;
  let sawScan = false;
  while (position + 1 < bytes.length) {
    if (bytes[position] !== 0xff) return false;
    while (bytes[position] === 0xff) position += 1;
    if (position >= bytes.length) return false;
    const marker = bytes[position++]!;
    if (marker === 0x00 || marker === 0xd8 || marker === 0xd9) return false;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (position + 2 > bytes.length) return false;
    const size = readU16BE(bytes, position);
    if (size < 2 || position + size > bytes.length) return false;
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (size < 7 || readU16BE(bytes, position + 3) === 0 || readU16BE(bytes, position + 5) === 0)
        return false;
      sawFrame = true;
    }
    if (marker === 0xda) {
      if (!sawFrame) return false;
      sawScan = true;
      position += size;
      break;
    }
    position += size;
  }
  if (!sawScan) return false;
  while (position + 1 < bytes.length) {
    if (bytes[position] !== 0xff) {
      position += 1;
      continue;
    }
    const marker = bytes[position + 1]!;
    if (marker === 0x00 || (marker >= 0xd0 && marker <= 0xd7)) {
      position += 2;
      continue;
    }
    if (marker === 0xff) {
      position += 1;
      continue;
    }
    if (marker === 0xd9) return position + 2 === bytes.length;
    if (marker === 0xd8 || marker === 0x01) {
      position += 2;
      continue;
    }
    if (position + 4 > bytes.length) return false;
    const size = readU16BE(bytes, position + 2);
    if (size < 2 || position + 2 + size > bytes.length) return false;
    position += 2 + size;
  }
  return false;
}

function isWebp(bytes: Uint8Array): boolean {
  if (bytes.length < 20 || !asciiAt(bytes, 0, 'RIFF') || !asciiAt(bytes, 8, 'WEBP')) return false;
  if (readU32LE(bytes, 4) + 8 !== bytes.length) return false;
  let position = 12;
  let sawImage = false;
  while (position + 8 <= bytes.length) {
    const size = readU32LE(bytes, position + 4);
    const next = position + 8 + size + (size & 1);
    if (next > bytes.length) return false;
    if (asciiAt(bytes, position, 'VP8 ')) {
      if (
        size < 10 ||
        bytes[position + 11] !== 0x9d ||
        bytes[position + 12] !== 0x01 ||
        bytes[position + 13] !== 0x2a
      )
        return false;
      if (
        (readU16LE(bytes, position + 14) & 0x3fff) === 0 ||
        (readU16LE(bytes, position + 16) & 0x3fff) === 0
      )
        return false;
      sawImage = true;
    } else if (asciiAt(bytes, position, 'VP8L')) {
      if (size < 5 || bytes[position + 8] !== 0x2f) return false;
      const bits = readU32LE(bytes, position + 9);
      if (bits >>> 29 !== 0) return false;
      sawImage = true;
    } else if (asciiAt(bytes, position, 'VP8X')) {
      if (
        size < 10 ||
        readU24LE(bytes, position + 12) === 0 ||
        readU24LE(bytes, position + 15) === 0
      )
        return false;
    } else if (asciiAt(bytes, position, 'ANMF')) {
      sawImage = true;
    }
    position = next;
  }
  return sawImage && position === bytes.length;
}

/** Identify a complete supported image by its validated container; never trust a MIME label. */
export function sniffImageMime(bytes: Uint8Array): ImageAssetMimeType | null {
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_ASSET_BYTES) return null;
  if (isPng(bytes)) return 'image/png';
  if (isJpeg(bytes)) return 'image/jpeg';
  if (isGif(bytes)) return 'image/gif';
  if (isWebp(bytes)) return 'image/webp';
  return null;
}

/** Canonical Markdown destination for one managed image. */
export function imageAssetReference(id: string, mimeType: ImageAssetMimeType): string {
  return `assets/${id}.${extensionByMime[mimeType]}`;
}

interface ImageAssetReference {
  id: string;
  mimeType: ImageAssetMimeType;
}

/** Parse only the exact managed-reference form; ordinary URLs are untouched. */
export function parseImageAssetReference(reference: string): ImageAssetReference | null {
  const match = ASSET_REFERENCE_PATTERN.exec(reference);
  if (!match) return null;
  const mimeType = mimeByExtension[match[2] ?? ''];
  return mimeType ? { id: match[1] ?? '', mimeType } : null;
}

/** Public projection used by the shared UI and API results. */
export function imageAssetInfo(asset: StoredImageAsset): ImageAssetInfo {
  return {
    id: asset.id,
    docId: asset.docId,
    name: asset.name,
    mimeType: asset.mimeType,
    size: asset.size,
    createdAt: asset.createdAt,
    ref: imageAssetReference(asset.id, asset.mimeType),
  };
}

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let index = 0; index < BASE64_ALPHABET.length; index += 1)
    table[BASE64_ALPHABET.charCodeAt(index)] = index;
  return table;
})();

/** Encode bytes as base64 without depending on a DOM or Node runtime. */
export function encodeAssetBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  let chunk = '';
  for (let offset = 0; offset < bytes.length; offset += 3) {
    const first = bytes[offset] ?? 0;
    const second = bytes[offset + 1] ?? 0;
    const third = bytes[offset + 2] ?? 0;
    const block = (first << 16) | (second << 8) | third;
    chunk +=
      BASE64_ALPHABET[(block >>> 18) & 63]! +
      BASE64_ALPHABET[(block >>> 12) & 63]! +
      (offset + 1 < bytes.length ? BASE64_ALPHABET[(block >>> 6) & 63]! : '=') +
      (offset + 2 < bytes.length ? BASE64_ALPHABET[block & 63]! : '=');
    if (chunk.length >= 65_536) {
      parts.push(chunk);
      chunk = '';
    }
  }
  parts.push(chunk);
  return parts.join('');
}

/** Decode strict base64; malformed input returns null instead of silent garbage. */
export function decodeAssetBase64(base64: string): Uint8Array | null {
  if (typeof base64 !== 'string' || base64.length % 4 !== 0) return null;
  if (base64.length === 0) return new Uint8Array();
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const bytes = new Uint8Array((base64.length / 4) * 3 - padding);
  let output = 0;
  for (let index = 0; index < base64.length; index += 4) {
    const last = index + 4 === base64.length;
    const firstCode = base64.charCodeAt(index);
    const secondCode = base64.charCodeAt(index + 1);
    const thirdCode = base64.charCodeAt(index + 2);
    const fourthCode = base64.charCodeAt(index + 3);
    const first = firstCode < 128 ? (BASE64_LOOKUP[firstCode] ?? -1) : -1;
    const second = secondCode < 128 ? (BASE64_LOOKUP[secondCode] ?? -1) : -1;
    if (first < 0 || second < 0) return null;
    if (thirdCode === 61) {
      if (!last || fourthCode !== 61) return null;
      bytes[output++] = (first << 2) | (second >> 4);
      break;
    }
    const third = thirdCode < 128 ? (BASE64_LOOKUP[thirdCode] ?? -1) : -1;
    if (third < 0) return null;
    if (fourthCode === 61) {
      if (!last) return null;
      bytes[output++] = (first << 2) | (second >> 4);
      bytes[output++] = (second << 4) | (third >> 2);
      break;
    }
    const fourth = fourthCode < 128 ? (BASE64_LOOKUP[fourthCode] ?? -1) : -1;
    if (fourth < 0) return null;
    bytes[output++] = (first << 2) | (second >> 4);
    bytes[output++] = (second << 4) | (third >> 2);
    bytes[output++] = (third << 6) | fourth;
  }
  return bytes.slice(0, output);
}

/** Normalize a source filename into a bounded display/export name. */
export function imageAssetName(value: unknown, mimeType: ImageAssetMimeType): string {
  const extension = extensionByMime[mimeType];
  const clean =
    typeof value === 'string'
      ? value
          .split(/[\\/]/)
          .at(-1)!
          .replace(/[\u0000-\u001f<>:"|?*]/g, '-')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 120)
      : '';
  return clean || `image.${extension}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Validate a persisted record as untrusted data before exposing its bytes. */
export function decodeStoredImageAsset(
  value: unknown,
): (StoredImageAsset & { data: Uint8Array }) | null {
  if (!isRecord(value)) return null;
  const { id, docId, name, mimeType, size, createdAt, base64 } = value;
  if (
    typeof id !== 'string' ||
    !ASSET_ID_PATTERN.test(id) ||
    !(docId === null || (typeof docId === 'string' && docId.length > 0)) ||
    typeof name !== 'string' ||
    name.length === 0 ||
    name.length > 240 ||
    !IMAGE_ASSET_MIME_TYPES.includes(mimeType as ImageAssetMimeType) ||
    typeof size !== 'number' ||
    !Number.isSafeInteger(size) ||
    size <= 0 ||
    size > MAX_IMAGE_ASSET_BYTES ||
    typeof createdAt !== 'string' ||
    !Number.isFinite(Date.parse(createdAt)) ||
    typeof base64 !== 'string'
  )
    return null;
  const data = decodeAssetBase64(base64);
  if (!data || data.length !== size || sniffImageMime(data) !== mimeType) return null;
  return {
    id,
    docId,
    name,
    mimeType: mimeType as ImageAssetMimeType,
    size,
    createdAt,
    base64,
    data,
  };
}

/** Fill the persisted record from a validated upload. */
export function createStoredImageAsset(input: {
  id: string;
  docId: string | null;
  name?: string;
  dataBase64: string;
  createdAt: string;
}):
  | { ok: true; asset: StoredImageAsset }
  | { ok: false; code: 'IMAGE_INVALID' | 'IMAGE_TOO_LARGE' | 'IMAGE_UNSUPPORTED' } {
  const bytes = decodeAssetBase64(input.dataBase64);
  if (!bytes) return { ok: false, code: 'IMAGE_INVALID' };
  if (bytes.length === 0) return { ok: false, code: 'IMAGE_INVALID' };
  if (bytes.length > MAX_IMAGE_ASSET_BYTES) return { ok: false, code: 'IMAGE_TOO_LARGE' };
  const mimeType = sniffImageMime(bytes);
  if (!mimeType) return { ok: false, code: 'IMAGE_UNSUPPORTED' };
  return {
    ok: true,
    asset: {
      id: input.id,
      docId: input.docId,
      name: imageAssetName(input.name, mimeType),
      mimeType,
      size: bytes.length,
      createdAt: input.createdAt,
      base64: input.dataBase64,
    },
  };
}
