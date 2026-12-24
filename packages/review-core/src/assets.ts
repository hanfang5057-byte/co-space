/** Limits and byte-level helpers for images stored in a CoSpace profile. */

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
export const IMAGE_ASSET_META_PREFIX = 'asset:';

/** Metadata key local images use inside a profile's existing meta range. */
export function imageAssetMetaKey(id: string): string {
  return `${IMAGE_ASSET_META_PREFIX}${id}`;
}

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

/** Host storage contract for local document images. */
export interface ImageAssetStorage {
  putAsset(asset: StoredImageAsset): void | Promise<void>;
  getAsset(id: string): StoredImageAsset | null | Promise<StoredImageAsset | null>;
  listAssets(): StoredImageAsset[] | Promise<StoredImageAsset[]>;
  deleteAssets(ids: string[]): void | Promise<void>;
}

/** Identify a supported image by its signature; never trust a MIME label. */
export function sniffImageMime(bytes: Uint8Array): ImageAssetMimeType | null {
  const starts = (...signature: number[]) =>
    signature.every((value, index) => bytes[index] === value);
  const ascii = (offset: number, text: string) =>
    [...text].every((character, index) => bytes[offset + index] === character.charCodeAt(0));
  if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return 'image/png';
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg';
  if (bytes.length >= 6 && (ascii(0, 'GIF89a') || ascii(0, 'GIF87a'))) return 'image/gif';
  if (bytes.length >= 12 && ascii(0, 'RIFF') && ascii(8, 'WEBP')) return 'image/webp';
  return null;
}

/** Canonical Markdown destination for one managed image. */
export function imageAssetReference(id: string, mimeType: ImageAssetMimeType): string {
  return `assets/${id}.${extensionByMime[mimeType]}`;
}

/** Parse only the exact managed-reference form; ordinary URLs are untouched. */
export function parseImageAssetReference(
  reference: string,
): { id: string; mimeType: ImageAssetMimeType } | null {
  const match = ASSET_REFERENCE_PATTERN.exec(reference);
  if (!match) return null;
  const extension = match[2] ?? '';
  const mimeType = mimeByExtension[extension];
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

/** Encode bytes as base64 without relying on a DOM or Node runtime. */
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
  const extensions = extensionByMime[mimeType];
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
  if (!clean) return `image.${extensions}`;
  if (new RegExp(`\\.${extensions === 'jpg' ? 'jpe?g' : extensions}$`, 'i').test(clean))
    return clean;
  return `${clean}.${extensions}`;
}

/** Strictly decode one persisted local image. Returns null for corrupt data. */
export function decodeStoredImageAsset(value: unknown): StoredImageAsset | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.id !== 'string' || !/^[0-9A-Za-z]{16}$/.test(record.id)) return null;
  if (record.docId !== null && record.docId !== undefined && typeof record.docId !== 'string')
    return null;
  if (typeof record.name !== 'string' || record.name.length === 0 || record.name.length > 160)
    return null;
  if (
    typeof record.mimeType !== 'string' ||
    !(IMAGE_ASSET_MIME_TYPES as readonly string[]).includes(record.mimeType)
  )
    return null;
  const mimeType = record.mimeType as ImageAssetMimeType;
  if (
    typeof record.size !== 'number' ||
    !Number.isSafeInteger(record.size) ||
    record.size <= 0 ||
    record.size > MAX_IMAGE_ASSET_BYTES
  )
    return null;
  if (typeof record.createdAt !== 'string' || typeof record.base64 !== 'string') return null;
  const bytes = decodeAssetBase64(record.base64);
  if (!bytes || bytes.length !== record.size || sniffImageMime(bytes) !== mimeType) return null;
  return {
    id: record.id,
    docId: typeof record.docId === 'string' ? record.docId : null,
    name: record.name,
    mimeType,
    size: record.size,
    createdAt: record.createdAt,
    base64: record.base64,
  };
}
