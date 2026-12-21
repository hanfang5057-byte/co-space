/**
 * Decide whether a release may move a dist-tag, using SemVer 2.0.0 precedence.
 *
 * The publish workflows used to ask `sort -V` which of the tag's current version
 * and the new version is greater. Version sort is not SemVer: it compares a
 * release against its own prerelease as plain strings, so `0.2.3-rc.1` sorts
 * after `0.2.3`. Promoting the legacy server from `0.2.3-rc.1` to `0.2.3` was
 * therefore rejected as "moving the latest dist-tag backwards", which is the
 * exact promotion the release process needs. BSD `sort` does not even accept
 * `-V`, so the check also could not run off Linux.
 *
 * Usage:
 *   node scripts/compare-semver.mts <candidate> <current>
 *
 * Exit codes: 0 when candidate >= current (the tag move is allowed),
 * 1 when candidate < current (backwards), 2 on invalid input.
 */
import { pathToFileURL } from 'node:url';

/** Core fields are numeric and must not carry leading zeros; prerelease and build identifiers are dot-separated. */
const SEMVER =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:[0-9A-Za-z-]+)(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;
const NUMERIC = /^\d+$/;

/**
 * @param {string} input
 * @returns {{ major: number, minor: number, patch: number, prerelease: string[] }}
 */
interface ParsedVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}
export function parseVersion(input: string): ParsedVersion {
  if (typeof input !== 'string')
    throw new TypeError(`version must be a string, received ${typeof input}`);
  const match = SEMVER.exec(input.trim());
  if (!match) throw new Error(`not a SemVer 2.0.0 version: ${JSON.stringify(input)}`);
  const [, major, minor, patch, prerelease] = match;
  const prereleaseIdentifier: string[] = prerelease ? prerelease.split('.') : [];
  for (const identifier of prereleaseIdentifier) {
    if (NUMERIC.test(identifier) && identifier.length > 1 && identifier.startsWith('0'))
      throw new Error(
        `numeric prerelease identifiers must not have leading zeroes: ${JSON.stringify(input)}`,
      );
  }
  return {
    major: Number(major),
    minor: Number(minor),
    patch: Number(patch),
    prerelease: prereleaseIdentifier,
  };
}

/** Return the next stable patch version, promoting a prerelease to its stable version first. */
export function nextPatchVersion(input: string): string {
  const version = parseVersion(input);
  const patch = version.prerelease.length > 0 ? version.patch : version.patch + 1;
  return `${version.major}.${version.minor}.${patch}`;
}

/** Numeric identifiers compare numerically and rank below alphanumeric ones; ASCII order otherwise. */
function compareIdentifiers(left: string, right: string): number {
  const leftNumeric = NUMERIC.test(left);
  const rightNumeric = NUMERIC.test(right);
  if (leftNumeric && rightNumeric) {
    if (left.length !== right.length) return left.length < right.length ? -1 : 1;
    return left === right ? 0 : left < right ? -1 : 1;
  }
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/**
 * SemVer precedence: negative when `left` is older, positive when newer, 0 when equal.
 * Build metadata is ignored, as the specification requires.
 *
 * @param {string} left
 * @param {string} right
 * @returns {number}
 */
export function compareVersions(left: string, right: string): number {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (const key of ['major', 'minor', 'patch'] as const) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  // A release outranks any of its own prereleases.
  if (a.prerelease.length === 0 && b.prerelease.length === 0) return 0;
  if (a.prerelease.length === 0) return 1;
  if (b.prerelease.length === 0) return -1;
  const length = Math.max(a.prerelease.length, b.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftIdentifier = a.prerelease[index];
    const rightIdentifier = b.prerelease[index];
    // A larger set of fields has higher precedence when all preceding fields are equal.
    if (leftIdentifier === undefined) return -1;
    if (rightIdentifier === undefined) return 1;
    const difference = compareIdentifiers(leftIdentifier, rightIdentifier);
    if (difference !== 0) return difference;
  }
  return 0;
}

function main() {
  const [candidate, current] = process.argv.slice(2);
  if (!candidate || !current) {
    console.error('compare-semver: usage: node scripts/compare-semver.mts <candidate> <current>');
    process.exit(2);
  }
  let result: number;
  try {
    result = compareVersions(candidate, current);
  } catch (error: unknown) {
    console.error(`compare-semver: ${error instanceof Error ? error.message : 'invalid input'}`);
    process.exit(2);
  }
  if (result < 0) {
    console.error(`compare-semver: ${candidate} is older than ${current}`);
    process.exit(1);
  }
  console.log(
    `compare-semver: ${candidate} ${result === 0 ? 'equals' : 'is newer than'} ${current}`,
  );
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
