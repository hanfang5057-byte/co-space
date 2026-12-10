/**
 * Point every published URL at one site.
 *
 * The site base appears in four places that must move together when CoSpace
 * switches to its EdgeOne Makers domain: the site build default, both installer
 * fallbacks, and the Agent instruction copied from the popup. `check:site-base`
 * fails when they disagree, so switching by hand is error-prone; this command
 * updates all four and then asks the locale generator to refresh the catalogs.
 *
 * Usage:
 *   node scripts/set-site-base.mts https://example.com/co-space
 *   node scripts/set-site-base.mts --check
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** Files that embed the site base, with the shape used to find it. */
const SURFACES = [
  { file: 'scripts/build-site.mts', pattern: /const DEFAULT_SITE_BASE_URL = '[^']+'/ },
  { file: 'install/install.sh', pattern: /SITE_BASE="https:\/\/[^"]+"/ },
  { file: 'install/install.ps1', pattern: /\$siteBase = 'https:\/\/[^']+'/ },
  // The instruction embeds `<base>/install/install.sh` and `install.ps1`, so the
  // prefix before that suffix is the base; this also works for a root domain and
  // for switching a second time.
  {
    file: 'packages/locales/extension/en.json',
    pattern: /https:\/\/[^"\s]+?(?=\/install\/install\.(?:sh|ps1))/g,
  },
  {
    file: 'packages/locales/extension/zh.json',
    pattern: /https:\/\/[^"\s]+?(?=\/install\/install\.(?:sh|ps1))/g,
  },
];

/** Validate and normalise the requested base URL. */
function normalise(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`not a URL: ${raw}`);
  }
  if (url.protocol !== 'https:') throw new Error('the site base must use https');
  if (url.search || url.hash) throw new Error('the site base must not carry a query or fragment');
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

const requested = process.argv.slice(2).find((argument) => !argument.startsWith('--'));
const checkOnly = process.argv.includes('--check');
if (!requested && !checkOnly) {
  console.error('usage: node scripts/set-site-base.mts https://example.com/co-space');
  process.exit(2);
}

if (checkOnly) {
  const { spawnSync } = await import('node:child_process');
  const result = spawnSync(process.execPath, ['scripts/check-site-base.mts'], {
    cwd: root,
    stdio: 'inherit',
  });
  process.exit(result.status ?? 1);
}

const base = normalise(requested ?? '');
for (const { file, pattern } of SURFACES) {
  const absolute = path.join(root, file);
  const text = await readFile(absolute, 'utf8');
  const matches = text.match(pattern);
  if (!matches || matches.length === 0) throw new Error(`${file} no longer contains a site base`);
  const updated = text.replace(pattern, () => {
    if (file.endsWith('build-site.mts')) return `const DEFAULT_SITE_BASE_URL = '${base}'`;
    if (file.endsWith('install.sh')) return `SITE_BASE="${base}"`;
    if (file.endsWith('install.ps1')) return `$siteBase = '${base}'`;
    return base;
  });
  if (updated !== text) await writeFile(absolute, updated);
  console.log(`${file}: ${matches.length} reference(s) → ${base}`);
}

console.log(`
Next:
  npm run generate:locales
  npm run check:site-base
  npm run build:browser-extension   # the popup instruction ships in the extension
  npm run build:site                # the page and /install scripts use the new base
`);
