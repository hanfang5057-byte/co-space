/**
 * Companion downloads rendered by the install page.
 *
 * `scripts/build-site.mts` validates `apps/site/downloads` and injects this
 * data with esbuild's `define`, so the static page and the dehydrated React
 * tree agree. Without a published downloads tree the value is null and the
 * page shows the "not published yet" state instead of inventing a link.
 */

/** One downloadable Companion archive. */
export interface CompanionDownloadAsset {
  /** Operating system, e.g. `darwin`. */
  readonly os: string;
  /** CPU architecture, e.g. `arm64`. */
  readonly arch: string;
  /** Archive container, e.g. `tar.gz`. */
  readonly format: string;
  /** File name inside the version directory. */
  readonly file: string;
  /** Relative download link from the site root. */
  readonly href: string;
  /** Archive size in bytes. */
  readonly size: number;
  /** Archive SHA-256, lowercase hex. */
  readonly sha256: string;
}

/** Published Companion downloads, already validated by the site build. */
export interface CompanionDownloads {
  /** Published Companion version. */
  readonly companionVersion: string;
  /** Absolute URL of the version manifest used by the Agent instruction. */
  readonly manifestUrl: string;
  readonly assets: readonly CompanionDownloadAsset[];
}

declare global {
  /** Replaced by the site build; null when no downloads are published. */
  var __COSPACE_COMPANION_DOWNLOADS__: CompanionDownloads | null;
}

/** Published Companion downloads, or null when this build has none. */
export const companionDownloads: CompanionDownloads | null =
  typeof __COSPACE_COMPANION_DOWNLOADS__ === 'undefined' ? null : __COSPACE_COMPANION_DOWNLOADS__;
