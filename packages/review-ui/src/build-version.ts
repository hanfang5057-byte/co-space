export function displayBuildVersion(version: string | null | undefined, debug = false): string {
  const release = String(version || 'development').split('+', 1)[0] ?? 'development';
  return debug && release !== 'development' && !release.endsWith('-dev')
    ? `${release}-dev`
    : release;
}
