export function displayBuildVersion(version, debug = false) {
  const release = String(version || 'development').split('+', 1)[0];
  return debug && release !== 'development' && !release.endsWith('-dev') ? `${release}-dev` : release;
}
