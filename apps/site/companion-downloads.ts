/**
 * Release asset metadata injected into the site build.
 *
 * The built installers and extension archive remain published under /downloads
 * for the extension popup and Agent setup; the page itself only links the store.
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

/** The browser-extension package published beside the page, when one exists. */
export interface ExtensionDownload {
  /** Extension version recorded in the packaged manifest. */
  readonly version: string;
  /** Absolute download link from the site root. */
  readonly href: string;
  /** File name inside the site output. */
  readonly file: string;
  /** Archive size in bytes. */
  readonly size: number;
  /** Archive SHA-256, lowercase hex. */
  readonly sha256: string;
}
