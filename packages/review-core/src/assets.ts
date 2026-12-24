/**
 * Storage port shapes for immutable image assets.
 *
 * The validation and codec rules live once in the shared adapter contract.
 * This file only describes the persistence interface the storage adapters
 * implement and the metadata key namespace they use.
 */

export type ImageAssetMimeType = 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';

/** Metadata key local images use inside a profile's existing meta range. */
export const IMAGE_ASSET_META_PREFIX = 'asset:';
export function imageAssetMetaKey(id: string): string {
  return `${IMAGE_ASSET_META_PREFIX}${id}`;
}

export interface StoredImageAsset {
  id: string;
  docId: string | null;
  name: string;
  mimeType: ImageAssetMimeType;
  size: number;
  createdAt: string;
  base64: string;
}

export interface ImageAssetData {
  id: string;
  docId: string | null;
  name: string;
  mimeType: ImageAssetMimeType;
  size: number;
  createdAt: string;
  ref: string;
  base64: string;
}

export interface ImageAssetStorage {
  putAsset(asset: StoredImageAsset): void | Promise<void>;
  getAsset(id: string): StoredImageAsset | null | Promise<StoredImageAsset | null>;
  listAssets(): StoredImageAsset[] | Promise<StoredImageAsset[]>;
  deleteAssets(ids: string[]): void | Promise<void>;
}
