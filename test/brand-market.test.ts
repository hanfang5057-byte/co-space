import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const root = new URL('../', import.meta.url);
interface BrandMetadata {
  name: Record<'zh' | 'en', string>;
  description: Record<'zh' | 'en', string>;
  icon: string;
}
interface MarketEntry {
  name: string;
  title?: unknown;
  description?: unknown;
  versions?: unknown[];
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
function parseMarketEntries(value: unknown): MarketEntry[] {
  if (!Array.isArray(value)) throw new TypeError('Expected plugins array');
  return value.map((entry) => {
    const candidate = record(entry);
    if (typeof candidate.name !== 'string' || typeof candidate.icon !== 'string')
      throw new TypeError('Expected market name and icon');
    return {
      name: candidate.name,
      icon: candidate.icon,
      title: candidate.title,
      description: candidate.description,
      versions: Array.isArray(candidate.versions) ? candidate.versions : undefined,
    };
  });
}

test('brand metadata drives plugin, package, and market display strings', async () => {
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

  const market = record(await readJson('market/index.json'));
  const plugin = parseMarketEntries(market.plugins).find((entry) => entry.name === manifest.name);
  assert.ok(plugin, 'market/index.json must list the DSH plugin');
  assert.deepEqual(plugin.title, brand.name, 'market title must come from the brand metadata');
  assert.deepEqual(
    plugin.description,
    brand.description,
    'market description must come from the brand metadata',
  );
  assert.ok(
    plugin.versions && plugin.versions.length > 0,
    'market/index.json must keep its publish history',
  );

  const [marketIcon, brandIcon] = await Promise.all([
    readFile(new URL(`market/${plugin.icon}`, root)),
    readFile(new URL(brand.icon, root)),
  ]);
  assert.deepEqual(marketIcon, brandIcon, 'the market icon must be a copy of the brand icon');
});
