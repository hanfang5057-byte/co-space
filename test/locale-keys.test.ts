import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const localeSource = await readFile(path.join(root, 'packages/review-ui/src/locale.ts'), 'utf8');

/**
 * Collect the literal keys of one exported dictionary in `locale.ts`.
 * @param {string} name - exported dictionary name, `zh` or `en`.
 * @returns {Set<string>} keys declared in that dictionary.
 */
function dictionaryKeys(name: string): Set<string> {
  const start = localeSource.indexOf(`export const ${name} = {`);
  assert.notEqual(start, -1, `${name} dictionary is declared`);
  const end = localeSource.indexOf('\n};', start);
  assert.notEqual(end, -1, `${name} dictionary is closed`);
  const keys = new Set<string>();
  for (const match of localeSource.slice(start, end).matchAll(/^\s*['"]([^'"]+)['"]:/gm)) {
    const key = match[1];
    if (key !== undefined) keys.add(key);
  }
  return keys;
}

/**
 * List TypeScript sources below a directory.
 * @param {string} dir - absolute directory to walk.
 * @returns {Promise<string[]>} absolute paths of `.ts` and `.tsx` files.
 */
async function sourceFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFiles(full)));
    else if (/\.tsx?$/.test(entry.name)) files.push(full);
  }
  return files;
}

test('every literal translation key in the client UI exists in both dictionaries', async () => {
  const zh = dictionaryKeys('zh');
  const en = dictionaryKeys('en');
  const files = [
    ...(await sourceFiles(path.join(root, 'adapters/dsh/client'))),
    ...(await sourceFiles(path.join(root, 'packages/review-ui/src'))),
  ];
  const missing: string[] = [];
  let checked = 0;
  for (const file of files) {
    const source = await readFile(file, 'utf8');
    for (const match of source.matchAll(/\bt\(\s*['"]([A-Za-z0-9_.]+)['"]/g)) {
      const key = match[1];
      if (key === undefined) continue;
      checked += 1;
      if (!zh.has(key) || !en.has(key)) missing.push(`${key} (${path.relative(root, file)})`);
    }
  }
  // A translator falls back to printing the raw key, so an unknown key ships as visible UI text.
  assert.ok(checked >= 100, `scanned ${checked} literal translation keys`);
  assert.deepEqual(missing, []);
});

test('the zh and en dictionaries define the same keys', () => {
  const zh = dictionaryKeys('zh');
  const en = dictionaryKeys('en');
  assert.deepEqual(
    [...zh].filter((key) => !en.has(key)),
    [],
  );
  assert.deepEqual(
    [...en].filter((key) => !zh.has(key)),
    [],
  );
});
