/**
 * Companion release asset metadata injected into the site build.
 *
 * The built installers and Companion archives remain published under /downloads
 * for the extension popup and Agent setup; the page itself only links the store
 * and public GitHub Releases.
 */

/** Published Companion downloads, already validated by the site build. */
export interface CompanionDownloads {
  /** Published Companion version. */
  readonly companionVersion: string;
  /** Absolute URL of the version manifest used by Agent setup. */
  readonly manifestUrl: string;
  readonly assets: readonly {
    readonly os: string;
    readonly arch: string;
    readonly format: string;
    readonly file: string;
    readonly href: string;
    readonly size: number;
    readonly sha256: string;
  }[];
}
