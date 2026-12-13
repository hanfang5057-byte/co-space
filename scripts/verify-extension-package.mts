/**
 * Verify an unpacked (or unzipped store) extension directory.
 *
 * The packager's allowlist and the pages' references drifted apart once already
 * (popup theme tokens), so the release flow re-checks the real artifact instead
 * of trusting the build. Run it on `dist/unpacked` during development and on the
 * unzipped archive (with `--store`) before uploading.
 *
 * Usage:
 *   node scripts/verify-extension-package.mts [directory] [--store]
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const storeMode = args.includes('--store');
const target = path.resolve(
  root,
  args.find((argument) => !argument.startsWith('--')) ?? 'apps/browser-extension/dist/unpacked',
);

if (!existsSync(target) || !statSync(target).isDirectory()) {
  console.error(`extension-package: ${path.relative(root, target)} does not exist`);
  process.exit(1);
}

const problems: string[] = [];
const notes: string[] = [];

function walk(directory: string, prefix = ''): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? walk(path.join(directory, entry.name), `${prefix}${entry.name}/`)
      : [`${prefix}${entry.name}`],
  );
}

const files = new Set(walk(target));

/** Resolve a page reference, rejecting anything outside the package. */
function localReference(page: string, value: string): string | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(value) || value.startsWith('//') || value.startsWith('#'))
    return null;
  const clean = value.split(/[?#]/)[0] ?? '';
  if (clean === '') return null;
  if (clean.split('/').includes('..')) {
    problems.push(`${page} references a path outside the package: ${value}`);
    return null;
  }
  if (!files.has(clean)) problems.push(`${page} references a missing file: ${value}`);
  return clean;
}

for (const page of ['popup.html', 'review.html']) {
  if (!files.has(page)) {
    problems.push(`missing page: ${page}`);
    continue;
  }
  const html = readFileSync(path.join(target, page), 'utf8');
  for (const match of html.matchAll(/(?:href|src)="([^"]+)"/g))
    localReference(page, match[1] ?? '');
}

for (const file of files) {
  if (!/\.(?:js|css)$/.test(file)) continue;
  const text = readFileSync(path.join(target, file), 'utf8');
  // Only hashed build assets (`assets/name-HASH.png`) are runtime references;
  // brand metadata also mentions an unhashed path that no page loads.
  for (const match of text.matchAll(/(?:\.\/)?(assets\/[\w.-]+-[A-Z0-9]{8}\.(?:png|svg|webp))/g)) {
    const asset = match[1] ?? '';
    if (!files.has(asset)) problems.push(`${file} references a missing asset: ${asset}`);
  }
}

const manifestFile = path.join(target, 'manifest.json');
if (!files.has('manifest.json')) problems.push('missing manifest.json');
else {
  let manifest: unknown;
  try {
    manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
  } catch {
    problems.push('manifest.json is not valid JSON');
  }
  if (manifest !== undefined) {
    const record = manifest as Record<string, unknown>;
    if (storeMode && 'key' in record)
      problems.push('store archive still carries the development key');
    if (!storeMode && 'key' in record) notes.push('development key present (expected in unpacked)');
    if (record.default_locale !== 'en') problems.push('manifest default_locale must be "en"');
    for (const locale of ['_locales/en/messages.json', '_locales/zh_CN/messages.json'])
      if (!files.has(locale)) problems.push(`missing locale catalog: ${locale}`);
    const markerPath = path.join(root, 'release/browser-extension-version.json');
    if (existsSync(markerPath)) {
      const marker = JSON.parse(readFileSync(markerPath, 'utf8')) as { version?: unknown };
      if (marker.version !== record.version)
        problems.push(
          `manifest version ${String(record.version)} does not match the release marker ${String(marker.version)}`,
        );
    } else notes.push('no release marker; skipped the version comparison');
  }
}

for (const file of files)
  if (/\.(?:map|ts|tsx|mts)$/.test(file)) problems.push(`non-shipping file in package: ${file}`);

const tokensFile = path.join(target, 'popup-tokens.css');
const uiFile = path.join(target, 'ui.css');
if (!files.has('popup-tokens.css')) problems.push('missing popup-tokens.css');
else if (files.has('ui.css')) {
  const tokens = readFileSync(tokensFile, 'utf8');
  const ui = readFileSync(uiFile, 'utf8');
  for (const match of ui.matchAll(/var\((--cospace-[\w-]+)\)/g)) {
    const name = match[1] ?? '';
    if (!new RegExp(`${name}\\s*:`).test(tokens))
      problems.push(`popup-tokens.css does not define ${name} used by ui.css`);
  }
  const names = (block: string): Set<string> =>
    new Set([...block.matchAll(/(--popup-[\w-]+)\s*:/g)].map((match) => match[1] ?? ''));
  const light = names(ui.match(/:root\s*\{([\s\S]*?)\}/)?.[1] ?? '');
  const dark = names(
    ui.match(/@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*:root\s*\{([\s\S]*?)\}/)?.[1] ?? '',
  );
  for (const name of light)
    if (!dark.has(name)) problems.push(`dark theme does not override ${name}`);
  for (const name of dark) if (!light.has(name)) problems.push(`dark theme adds unknown ${name}`);
}

for (const note of notes) console.log(`extension-package: note: ${note}`);
if (problems.length > 0) {
  for (const problem of problems) console.error(`extension-package: ${problem}`);
  console.error(
    `extension-package: ${problems.length} problem(s) in ${path.relative(root, target)}`,
  );
  process.exit(1);
}
console.log(
  `extension-package: ${files.size} files verified in ${path.relative(root, target)}${storeMode ? ' (store mode)' : ''}`,
);
