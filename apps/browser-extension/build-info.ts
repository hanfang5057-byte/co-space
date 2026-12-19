/**
 * Build flavor of this extension package.
 *
 * `dev:browser-extension` builds an unpacked debug package; the store package
 * is always a release build. The popup shows the `-dev` suffix so a locally
 * loaded debug extension is never mistaken for the released one.
 */
export const EXTENSION_DEBUG_BUILD =
  typeof __COSPACE_DEBUG_BUILD__ !== 'undefined' && __COSPACE_DEBUG_BUILD__ === true;

export const EXTENSION_BUILD_KIND: 'debug' | 'release' = EXTENSION_DEBUG_BUILD
  ? 'debug'
  : 'release';

/** Mark a debug build's displayed version without changing the release marker. */
export function extensionDisplayVersion(version: string, debug = EXTENSION_DEBUG_BUILD): string {
  const release = String(version || 'development').split('+', 1)[0] ?? 'development';
  return debug && release !== 'development' && !release.endsWith('-dev')
    ? `${release}-dev`
    : release;
}
