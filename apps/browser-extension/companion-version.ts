const stableVersionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

/** Compare stable CoSpace versions; return null when either value is not a stable SemVer. */
export function compareCompanionVersions(left: string, right: string): number | null {
  if (!stableVersionPattern.test(left) || !stableVersionPattern.test(right)) return null;
  const leftParts = left.split('.').map(Number);
  const rightParts = right.split('.').map(Number);
  for (const index of [0, 1, 2]) {
    const leftPart = leftParts[index];
    const rightPart = rightParts[index];
    if (leftPart === undefined || rightPart === undefined) return null;
    if (leftPart !== rightPart) return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}
