/**
 * Keep every published URL pointing at one site.
 *
 * The site base appears in several places that must change together when CoSpace
 * moves to its EdgeOne Makers domain: the site build default, both installer
 * fallbacks, the Agent instruction copied from the popup, and both page
 * templates. A release with a stale value silently sends users to the wrong
 * host, so fail loudly here.
 *
 * Usage: node scripts/check-site-base.mts
 */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Strip a trailing slash so every comparison uses the same shape. */
function normalise(url: string): string {
  return url.replace(/\/+$/, '');
}

const buildSite = await readFile(path.join(root, 'scripts/build-site.mts'), 'utf8');
const declared = /const DEFAULT_SITE_BASE_URL = '([^']+)'/.exec(buildSite)?.[1];
if (!declared) throw new Error('scripts/build-site.mts no longer declares DEFAULT_SITE_BASE_URL');
const expected = normalise(declared);

/** Files that must reference the same base, with the pattern used to find it. */
const surfaces: { file: string; pattern: RegExp; label: string }[] = [
  {
    file: 'install/install.sh',
    pattern: /SITE_BASE="(https:\/\/[^"]+)"/,
    label: 'installer fallback (macOS/Linux)',
  },
  {
    file: 'install/install.ps1',
    pattern: /\$siteBase = '(https:\/\/[^']+)'/,
    label: 'installer fallback (Windows)',
  },
  {
    file: 'packages/locales/extension/en.json',
    pattern: /curl -fsSL (https:\/\/[^/]+(?:\/[^/\s]+)*)\/install\/install\.sh/,
    label: 'English popup prompt',
  },
  {
    file: 'packages/locales/extension/zh.json',
    pattern: /curl -fsSL (https:\/\/[^/]+(?:\/[^/\s]+)*)\/install\/install\.sh/,
    label: 'Chinese popup prompt',
  },
];

const problems: string[] = [];
for (const { file, pattern, label } of surfaces) {
  const text = await readFile(path.join(root, file), 'utf8');
  const found = pattern.exec(text)?.[1];
  if (!found) {
    problems.push(`${file}: no site base found (${label})`);
    continue;
  }
  if (normalise(found) !== expected) problems.push(`${file}: ${normalise(found)} != ${expected}`);
}

// Canonical, hreflang, and social-preview URLs must also stay on one host.
for (const file of ['apps/site/index.html', 'apps/site/en.html']) {
  const text = await readFile(path.join(root, file), 'utf8');
  for (const match of text.matchAll(/https:\/\/[^"'\s]+/g)) {
    const url = match[0];
    if (url === expected || url.startsWith(`${expected}/`)) continue;
    problems.push(`${file}: ${url} is not under ${expected}`);
  }
}

if (problems.length > 0) {
  console.error(`check-site-base: site base mismatch, expected ${expected}`);
  for (const problem of problems) console.error(`  ${problem}`);
  console.error('Update every surface in one change, then rebuild the extension and site.');
  process.exit(1);
}
console.log(`check-site-base: all published URLs use ${expected}`);
