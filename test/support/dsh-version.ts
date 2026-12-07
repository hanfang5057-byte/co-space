/** Compare DSH releases for the `>=<floor>` requirement the plugin declares. */

interface ParsedVersion {
  core: [number, number, number];
  pre: string[];
}

/** Parse the `x.y.z[-pre]` shape the DSH release line uses. */
export function parseDshVersion(version: string): ParsedVersion {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version);
  if (!match) throw new Error(`not a semantic version: ${version}`);
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  return {
    core: [major, minor, patch],
    pre: match[4] ? match[4].split('.') : [],
  };
}

/** Semver prerelease ordering: numeric identifiers sort below alphanumeric ones. */
function comparePrerelease(left: readonly string[], right: readonly string[]): number {
  if (left.length === 0 && right.length === 0) return 0;
  if (left.length === 0) return 1;
  if (right.length === 0) return -1;
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const a = left[index];
    const b = right[index];
    if (a === undefined) return -1;
    if (b === undefined) return 1;
    const numericA = /^\d+$/.test(a);
    const numericB = /^\d+$/.test(b);
    if (numericA && numericB) {
      if (Number(a) !== Number(b)) return Number(a) - Number(b);
      continue;
    }
    if (numericA) return -1;
    if (numericB) return 1;
    if (a !== b) return a < b ? -1 : 1;
  }
  return 0;
}

/** Negative when `left` precedes `right`, zero when equal, positive when later. */
export function compareDshVersions(left: string, right: string): number {
  const a = parseDshVersion(left);
  const b = parseDshVersion(right);
  for (let index = 0; index < 3; index += 1) {
    const leftPart = a.core[index];
    const rightPart = b.core[index];
    if (leftPart !== rightPart) return (leftPart ?? 0) - (rightPart ?? 0);
  }
  return comparePrerelease(a.pre, b.pre);
}
