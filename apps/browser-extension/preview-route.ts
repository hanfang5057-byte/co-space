/**
 * Read the document id from the Host's review URL path.
 *
 * The first segment after `/review/` is the stable Host locator. The Host
 * validates that locator independently; the page only needs the document id.
 */
const PREVIEW_PATH = /^\/review\/[A-Za-z0-9_-]{32}\/([A-Za-z0-9_-]{1,1067})\/$/u;

export function previewDocumentIdFromPath(pathname: string): string | null {
  const encoded = PREVIEW_PATH.exec(pathname)?.[1];
  if (!encoded) return null;
  try {
    const bytes = Uint8Array.from(atob(encoded.replaceAll('-', '+').replaceAll('_', '/')), (char) =>
      char.charCodeAt(0),
    );
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes) || null;
  } catch {
    return null;
  }
}
