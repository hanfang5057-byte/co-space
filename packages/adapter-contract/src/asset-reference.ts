/**
 * Display/contract-side image-reference helpers.
 *
 * The review core owns the persisted asset model. The host-neutral UI may not
 * import that package at runtime, so this small codec mirrors the on-disk
 * reference/base64 rules without pulling storage or review logic into the UI.
 */

const ASSET_REFERENCE_PATTERN = /^assets\/([0-9A-Za-z]{16})\.(png|jpe?g|webp|gif)$/;
const MIME_BY_EXTENSION: Record<string, 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif'> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

interface ImageAssetReference {
  id: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
}

export function parseImageAssetReference(reference: string): ImageAssetReference | null {
  const match = ASSET_REFERENCE_PATTERN.exec(reference);
  if (!match) return null;
  const mimeType = MIME_BY_EXTENSION[match[2] ?? ''];
  return mimeType ? { id: match[1] ?? '', mimeType } : null;
}

/** Encode bytes as base64 in bounded chunks so large images do not overflow the stack. */
export function encodeAssetBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunk) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunk));
  }
  return btoa(binary);
}

/** Decode strict base64; malformed input returns null instead of silent garbage. */
export function decodeAssetBase64(base64: string): Uint8Array | null {
  if (typeof base64 !== 'string' || base64.length % 4 !== 0) return null;
  const padding = base64.endsWith('==') ? 2 : base64.endsWith('=') ? 1 : 0;
  const bodyLength = base64.length - padding;
  for (let index = 0; index < bodyLength; index += 1) {
    const code = base64.charCodeAt(index);
    const valid =
      (code >= 48 && code <= 57) ||
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      code === 43 ||
      code === 47;
    if (!valid) return null;
  }
  if (padding > 0 && bodyLength < 2) return null;
  let binary: string;
  try {
    binary = atob(base64);
  } catch {
    return null;
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}
