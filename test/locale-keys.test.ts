import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import en from '../packages/locales/review/en.json' with { type: 'json' };
import zh from '../packages/locales/review/zh.json' with { type: 'json' };
import extensionEn from '../packages/locales/extension/en.json' with { type: 'json' };
import extensionZh from '../packages/locales/extension/zh.json' with { type: 'json' };

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dictionaryKeys = (dictionary: Record<string, string>) => new Set(Object.keys(dictionary));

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
  const chineseKeys = dictionaryKeys(zh);
  const englishKeys = dictionaryKeys(en);
  const extensionChineseKeys = dictionaryKeys(extensionZh);
  const extensionEnglishKeys = dictionaryKeys(extensionEn);
  const files = [
    ...(await sourceFiles(path.join(root, 'adapters/dsh/client'))),
    ...(await sourceFiles(path.join(root, 'packages/review-ui/src'))),
    ...(await sourceFiles(path.join(root, 'apps/browser-extension'))),
  ];
  const missing: string[] = [];
  let checked = 0;
  for (const file of files) {
    const source = await readFile(file, 'utf8');
    for (const match of source.matchAll(/\bt\(\s*['"]([A-Za-z0-9_.]+)['"]/g)) {
      const key = match[1];
      if (key === undefined) continue;
      checked += 1;
      const isReviewKey = chineseKeys.has(key) || englishKeys.has(key);
      const isExtensionKey = extensionChineseKeys.has(key) || extensionEnglishKeys.has(key);
      if (!isReviewKey && !isExtensionKey) missing.push(`${key} (${path.relative(root, file)})`);
      if (isReviewKey && (!chineseKeys.has(key) || !englishKeys.has(key)))
        missing.push(`${key} (review locale pair, ${path.relative(root, file)})`);
      if (isExtensionKey && (!extensionChineseKeys.has(key) || !extensionEnglishKeys.has(key)))
        missing.push(`${key} (extension locale pair, ${path.relative(root, file)})`);
    }
  }
  // A translator falls back to printing the raw key, so an unknown key ships as visible UI text.
  assert.ok(checked >= 100, `scanned ${checked} literal translation keys`);
  assert.deepEqual(missing, []);
});

test('the zh and en dictionaries define the same keys', () => {
  const chineseKeys = dictionaryKeys(zh);
  const englishKeys = dictionaryKeys(en);
  assert.deepEqual(
    [...chineseKeys].filter((key) => !englishKeys.has(key)),
    [],
  );
  assert.deepEqual(
    [...englishKeys].filter((key) => !chineseKeys.has(key)),
    [],
  );
});
