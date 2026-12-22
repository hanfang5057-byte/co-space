import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
interface BrandMetadata {
  name: Record<'zh' | 'en', string>;
  description: Record<'zh' | 'en', string>;
  icon: string;
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function record(value: unknown): Record<string, unknown> {
  if (isRecord(value)) return value;
  throw new TypeError('Expected a JSON object');
}
function localized(value: unknown): Record<'zh' | 'en', string> {
  const candidate = record(value);
  if (typeof candidate.zh !== 'string' || typeof candidate.en !== 'string')
    throw new TypeError('Expected zh and en strings');
  return { zh: candidate.zh, en: candidate.en };
}
async function readJson(file: string): Promise<unknown> {
  return JSON.parse(await readFile(new URL(file, root), 'utf8'));
}
function parseBrand(value: unknown): BrandMetadata {
  const candidate = record(value);
  if (typeof candidate.icon !== 'string') throw new TypeError('Expected icon path');
  return {
    name: localized(candidate.name),
    description: localized(candidate.description),
    icon: candidate.icon,
  };
}

test('brand metadata drives plugin and package display strings', async () => {
  const brand = parseBrand(await readJson('packages/brand/metadata.json'));
  const manifest = record(await readJson('adapters/dsh/package.json'));
  if (typeof manifest.name !== 'string') throw new TypeError('Expected package name');

  for (const language of ['zh', 'en'] as const) {
    assert.ok(brand.name[language]?.length > 0, `name.${language} is required`);
    assert.ok(brand.description[language]?.length > 0, `description.${language} is required`);
  }

  // Bundle locale files carry only the detail document; title and description are injected at build time.
  for (const locale of ['zh', 'en']) {
    const data = record(await readJson(`adapters/dsh/locale/${locale}.json`));
    const meta = record(data.meta);
    assert.equal(
      meta.title,
      undefined,
      `adapters/dsh/locale/${locale}.json must not hardcode a title`,
    );
    assert.equal(
      meta.description,
      undefined,
      `adapters/dsh/locale/${locale}.json must not hardcode a description`,
    );
  }
});
