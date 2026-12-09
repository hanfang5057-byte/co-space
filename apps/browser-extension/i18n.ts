import chromeMessageMap from '../../packages/locales/chrome-message-map.json' with { type: 'json' };

interface ChromeMessageEntry {
  name: string;
  placeholders: string[];
}

const messageMap = new Map<string, ChromeMessageEntry>(Object.entries(chromeMessageMap));

/** Read a canonical CoSpace message from Chrome's selected locale catalog. */
function translate(
  namespace: 'review' | 'extension',
  key: string,
  vars: Record<string, string | number> = {},
): string {
  const entry = messageMap.get(`${namespace}.${key}`);
  if (!entry) return key;
  const substitutions = entry.placeholders.map((name) => String(vars[name] ?? ''));
  return (
    chrome.i18n.getMessage(entry.name, substitutions.length > 0 ? substitutions : undefined) || key
  );
}

/** Translate shared review UI copy using Chrome's locale catalog. */
export function translateReview(key: string, vars?: Record<string, string | number>): string {
  return translate('review', key, vars);
}

/** Translate browser extension copy using Chrome's locale catalog. */
export function translateExtension(key: string, vars?: Record<string, string | number>): string {
  return translate('extension', key, vars);
}
