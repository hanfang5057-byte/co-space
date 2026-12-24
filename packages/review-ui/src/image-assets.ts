import {
  decodeAssetBase64,
  encodeAssetBase64,
  parseImageAssetReference,
  sniffImageMime,
  type ReviewImageAsset,
} from '@cospace/adapter-contract';
import type { SpaceAdapter } from './space-adapter.ts';

/**
 * Browser-side resolver for locally stored document images.
 *
 * The Markdown keeps stable `assets/<id>.<ext>` references. Only this cache
 * turns them into object URLs for display; revoked URLs never enter the source.
 */
export class ImageAssetClient {
  private readonly urls = new Map<string, string>();
  private readonly pending = new Map<string, Promise<string | null>>();
  private readonly request: SpaceAdapter['reviewApi']['request'];
  private readonly docId: string | null;
  private disposed = false;

  constructor(request: SpaceAdapter['reviewApi']['request'], docId: string | null) {
    this.request = request;
    this.docId = docId;
  }

  urlFor(reference: string): string | null {
    return this.urls.get(reference) ?? null;
  }

  /** Resolve a managed reference to an object URL, reading it once if needed. */
  ensure(reference: string): Promise<string | null> {
    if (this.disposed) return Promise.resolve(null);
    const cached = this.urls.get(reference);
    if (cached) return Promise.resolve(cached);
    const running = this.pending.get(reference);
    if (running) return running;
    const parsed = parseImageAssetReference(reference);
    if (!parsed) return Promise.resolve(null);
    const task = this.request('readImageAsset', { id: parsed.id })
      .then((asset) => {
        if (!asset || this.disposed) return null;
        const bytes = decodeAssetBase64(asset.base64);
        if (!bytes) return null;
        return this.remember(asset.ref, bytes, asset.mimeType);
      })
      .catch(() => null)
      .finally(() => {
        this.pending.delete(reference);
      });
    this.pending.set(reference, task);
    return task;
  }

  /** Cache already-known bytes and create (or replace) the display URL. */
  remember(reference: string, bytes: Uint8Array, mimeType: string): string | null {
    if (this.disposed || typeof URL?.createObjectURL !== 'function') return null;
    const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mimeType }));
    const previous = this.urls.get(reference);
    if (previous) URL.revokeObjectURL(previous);
    this.urls.set(reference, url);
    return url;
  }

  async saveBytes(bytes: Uint8Array, name?: string): Promise<ReviewImageAsset> {
    if (!this.docId)
      throw Object.assign(new Error('An image requires an active document'), {
        code: 'IMAGE_STORAGE_UNAVAILABLE',
      });
    const mimeType = sniffImageMime(bytes);
    if (!mimeType)
      throw Object.assign(new Error('The image data is invalid'), { code: 'IMAGE_INVALID' });
    if (typeof createImageBitmap === 'function') {
      try {
        const bitmap = await createImageBitmap(
          new Blob([new Uint8Array(bytes)], { type: mimeType }),
        );
        bitmap.close();
      } catch {
        throw Object.assign(new Error('The image data is invalid'), { code: 'IMAGE_INVALID' });
      }
    }
    const info = await this.request('saveImageAsset', {
      docId: this.docId,
      ...(name ? { name } : {}),
      dataBase64: encodeAssetBase64(bytes),
    });
    this.remember(info.ref, bytes, info.mimeType);
    return info;
  }

  async readBytes(id: string): Promise<{ bytes: Uint8Array; mimeType: string } | null> {
    const asset = await this.request('readImageAsset', { id });
    if (!asset) return null;
    const bytes = decodeAssetBase64(asset.base64);
    return bytes ? { bytes, mimeType: asset.mimeType } : null;
  }

  dispose(): void {
    this.disposed = true;
    for (const url of this.urls.values()) URL.revokeObjectURL?.(url);
    this.urls.clear();
    this.pending.clear();
  }
}

export function prefetchImageAssets(
  client: ImageAssetClient | null,
  references: string[],
): Promise<Array<string | null>> {
  if (!client) return Promise.resolve(references.map(() => null));
  return Promise.all(references.map((reference) => client.ensure(reference)));
}
