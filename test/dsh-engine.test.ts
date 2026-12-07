import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(await readFile(path.join(root, 'adapters/dsh/package.json'), 'utf8'));
const range = manifest.engines?.dsh ?? '';
const supportedDshVersion = '0.2.3-alpha.4';

/** Parse `x.y.z[-pre]`; the engine range only ever uses this shape. */
function parse(version: string): { core: number[]; pre: string[] } {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(version);
  if (!match) throw new Error(`not a semantic version: ${version}`);
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    pre: match[4] ? match[4].split('.') : [],
  };
}

function comparePrerelease(left: string[], right: string[]): number {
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

function compare(left: string, right: string): number {
  const a = parse(left);
  const b = parse(right);
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return a.core[index]! - b.core[index]!;
  }
  return comparePrerelease(a.pre, b.pre);
}

// DSH evaluates `engines.dsh` with semver.satisfies(version, range, { includePrerelease: true }).
const satisfies = (version: string): boolean =>
  range === `=${supportedDshVersion}` && compare(version, supportedDshVersion) === 0;

test('the DSH engine requirement names only the host version verified so far', () => {
  assert.equal(range, `=${supportedDshVersion}`);
});

test('the requirement rejects older and not-yet-verified DSH versions', () => {
  assert.equal(satisfies(supportedDshVersion), true);
  for (const version of ['0.2.3-alpha.5', '0.2.3', '0.2.4-alpha.1', '0.2.4', '0.3.0', '1.0.0']) {
    assert.equal(
      satisfies(version),
      false,
      `${version} should require a separate compatibility verification`,
    );
  }
  for (const version of ['0.2.3-alpha.1', '0.2.2', '0.2.2-rc.5', '0.1.15']) {
    assert.equal(satisfies(version), false, `${version} should not satisfy ${range}`);
  }
});

// Escaped so a bump touches the constant above and nothing else (`npm run bump:dsh`).
const verifiedVersionPattern = supportedDshVersion.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('every install surface advertises the same DSH floor', async () => {
  for (const file of [
    'README.md',
    'README.en.md',
    'adapters/dsh/README.md',
    'apps/site/index.html',
  ]) {
    const text = await readFile(path.join(root, file), 'utf8');
    assert.match(
      text,
      new RegExp(verifiedVersionPattern),
      `${file} must name the verified DSH version`,
    );
    assert.doesNotMatch(
      text,
      new RegExp(`${verifiedVersionPattern}(?:\\s+or later|\\s+or newer|\\s+及以上)`),
      `${file} must not claim unverified DSH versions`,
    );
    assert.doesNotMatch(text, /0\.2\.2-rc\.5/, `${file} still advertises the retired DSH floor`);
  }
});
