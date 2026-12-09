import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLocaleArtifacts } from '../packages/locales/generator.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readJson = async (relativePath) => JSON.parse(await readFile(path.join(root, relativePath), 'utf8'));
const [reviewEn, reviewZh, extensionEn, extensionZh, manifest] = await Promise.all([
  readJson('packages/locales/review/en.json'),
  readJson('packages/locales/review/zh.json'),
  readJson('packages/locales/extension/en.json'),
  readJson('packages/locales/extension/zh.json'),
  readJson('apps/browser-extension/manifest.json'),
]);
const artifacts = buildLocaleArtifacts({ reviewEn, reviewZh, extensionEn, extensionZh });
if (manifest.default_locale !== 'en') throw new Error('Browser extension default_locale must be en');
for (const [field, key] of [
  ['name', 'extension_name'],
  ['description', 'extension_description'],
  ['action.default_title', 'extension_actionTitle'],
]) {
  const value = field.split('.').reduce((record, part) => record?.[part], manifest);
  if (value !== `__MSG_${key}__`) throw new Error(`Manifest ${field} must use __MSG_${key}__`);
  if (!artifacts.messages.en[key]) throw new Error(`Missing English Chrome message ${key}`);
}
console.log('Locale catalogs and browser manifest are valid.');
