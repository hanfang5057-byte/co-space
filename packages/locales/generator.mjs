const PLACEHOLDER = /\{([A-Za-z0-9_]+)\}/g;

/** @typedef {Record<string, string>} LocaleCatalog */
/** @typedef {{ message: string, description: string, placeholders?: Record<string, { content: string, example: string }> }} ChromeMessage */
/** @typedef {Record<string, ChromeMessage>} ChromeCatalog */
/** @typedef {{ name: string, placeholders: string[] }} ChromeMessageEntry */
/** @typedef {{ messages: { en: ChromeCatalog, zh_CN: ChromeCatalog }, map: Record<string, ChromeMessageEntry> }} LocaleArtifacts */

function placeholdersFor(message) {
  return [...new Set([...message.matchAll(PLACEHOLDER)].map((match) => match[1]))];
}

function assertCatalogPair(english, chinese, label) {
  const englishKeys = Object.keys(english).toSorted();
  const chineseKeys = Object.keys(chinese).toSorted();
  if (JSON.stringify(englishKeys) !== JSON.stringify(chineseKeys)) {
    throw new Error(`${label} locale catalogs have different message keys`);
  }
  for (const key of englishKeys) {
    if (typeof english[key] !== 'string' || typeof chinese[key] !== 'string') {
      throw new Error(`${label}.${key} must be a string in both locales`);
    }
    const englishPlaceholders = placeholdersFor(english[key]);
    const chinesePlaceholders = placeholdersFor(chinese[key]);
    if (JSON.stringify(englishPlaceholders) !== JSON.stringify(chinesePlaceholders)) {
      throw new Error(`${label}.${key} has mismatched placeholder names or order`);
    }
  }
}

function chromeMessageName(namespace, key) {
  return `${namespace}_${key.replaceAll('.', '_')}`;
}

function addCatalog(messages, map, namespace, catalog) {
  for (const [key, message] of Object.entries(catalog)) {
    const name = chromeMessageName(namespace, key);
    if (Object.hasOwn(messages, name)) throw new Error(`Duplicate Chrome message name: ${name}`);
    const names = placeholdersFor(message);
    const placeholders = Object.fromEntries(
      names.map((placeholder, index) => [
        placeholder.toUpperCase(),
        { content: `$${index + 1}`, example: placeholder },
      ]),
    );
    const chromeMessage = message.replace(PLACEHOLDER, (_match, placeholder) => `$${placeholder.toUpperCase()}$`);
    messages[name] = {
      message: chromeMessage,
      description: `CoSpace ${namespace} message: ${key}`,
      ...(names.length > 0 ? { placeholders } : {}),
    };
    map[`${namespace}.${key}`] = { name, placeholders: names };
  }
}

/** Validate canonical catalogs and produce Chrome catalogs plus their lookup map. */
/** @param {{ reviewEn: LocaleCatalog, reviewZh: LocaleCatalog, extensionEn: LocaleCatalog, extensionZh: LocaleCatalog }} catalogs */
/** @returns {LocaleArtifacts} */
export function buildLocaleArtifacts({ reviewEn, reviewZh, extensionEn, extensionZh }) {
  assertCatalogPair(reviewEn, reviewZh, 'review');
  assertCatalogPair(extensionEn, extensionZh, 'extension');

  /** @type {{ en: ChromeCatalog, zh_CN: ChromeCatalog }} */
  const messages = { en: {}, zh_CN: {} };
  /** @type {Record<string, ChromeMessageEntry>} */
  const map = {};
  addCatalog(messages.en, map, 'review', reviewEn);
  addCatalog(messages.zh_CN, map, 'review', reviewZh);
  addCatalog(messages.en, map, 'extension', extensionEn);
  addCatalog(messages.zh_CN, map, 'extension', extensionZh);

  return { messages, map };
}

/** Resolve named values using the placeholder order captured from the canonical catalog. */
/** @param {ChromeMessageEntry | undefined} entry @param {Record<string, string | number>} [values] @returns {string[] | undefined} */
export function chromeSubstitutions(entry, values = {}) {
  if (!entry || entry.placeholders.length === 0) return undefined;
  return entry.placeholders.map((name) => {
    const value = values[name];
    return typeof value === 'string' || typeof value === 'number' ? String(value) : '';
  });
}
