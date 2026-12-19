import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildLocaleArtifacts } from '../packages/locales/generator.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const readCatalog = async (relativePath) =>
  JSON.parse(await readFile(path.join(root, relativePath), 'utf8'));
const artifacts = buildLocaleArtifacts({
  reviewEn: await readCatalog('packages/locales/review/en.json'),
  reviewZh: await readCatalog('packages/locales/review/zh.json'),
  extensionEn: await readCatalog('packages/locales/extension/en.json'),
  extensionZh: await readCatalog('packages/locales/extension/zh.json'),
});
const requestedOutput = process.argv.slice(2).find((argument) => !argument.startsWith('-'));
const output = path.resolve(
  requestedOutput ??
    process.env.COSPACE_LOCALES_DIR ??
    path.join(root, 'apps/browser-extension/dist/unpacked'),
);
const mapPath = path.join(root, 'packages/locales/chrome-message-map.json');
for (const locale of Object.keys(artifacts.messages)) {
  const directory = path.join(output, '_locales', locale);
  await mkdir(directory, { recursive: true });
  await writeFile(
    path.join(directory, 'messages.json'),
    `${JSON.stringify(artifacts.messages[locale], null, 2)}\n`,
  );
}
// Product builds stage into a temporary directory; they must not rewrite a
// tracked file as a side effect.
if (process.env.COSPACE_SKIP_MESSAGE_MAP !== '1')
  await writeFile(mapPath, `${JSON.stringify(artifacts.map, null, 2)}\n`);
console.log(`Generated Chrome locale catalogs in ${path.join(output, '_locales')}`);
