import {
  MAX_IMAGE_ASSET_BYTES,
  sniffImageMime,
  type ImageAssetMimeType,
} from '@cospace/adapter-contract';

function invalidImage(code: 'IMAGE_INVALID' | 'IMAGE_TOO_LARGE'): never {
  throw Object.assign(
    new Error(
      code === 'IMAGE_TOO_LARGE' ? 'The image file is too large' : 'The image data is invalid',
    ),
    { code, faultDomain: 'core' },
  );
}

/**
 * Validate bytes before they enter a document or an export.
 *
 * The shared contract checks complete containers everywhere. When a browser
 * decoder exists it is the final authority on actual pixel readability; hosts
 * without one still reject truncated, CRC-invalid, and mismatched data.
 */
export async function validateImageBytes(
  bytes: Uint8Array,
  expectedMime?: ImageAssetMimeType,
): Promise<ImageAssetMimeType> {
  if (bytes.length === 0) invalidImage('IMAGE_INVALID');
  if (bytes.length > MAX_IMAGE_ASSET_BYTES) invalidImage('IMAGE_TOO_LARGE');
  const detected = sniffImageMime(bytes);
  if (!detected || (expectedMime && detected !== expectedMime)) invalidImage('IMAGE_INVALID');
  if (typeof createImageBitmap === 'function') {
    let bitmap: ImageBitmap | null = null;
    try {
      bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)], { type: detected }));
      if (bitmap.width <= 0 || bitmap.height <= 0) invalidImage('IMAGE_INVALID');
    } catch {
      invalidImage('IMAGE_INVALID');
    } finally {
      bitmap?.close();
    }
  }
  return detected;
}
