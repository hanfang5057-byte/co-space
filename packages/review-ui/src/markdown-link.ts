// Validate references against a fixed web base, never the host's origin.
// Only the original reference is stored, including //, path and fragment forms.
export function validHref(value: string): boolean {
  const href = value.trim();
  if (!href || /[\u007f-\u00a0\u200b-\u200d\u2028\u2029\ufeff]/u.test(href)) return false;
  for (const char of href) if (char.charCodeAt(0) < 32) return false;
  // Milkdown also strips spaces when it screens obfuscated schemes.
  const scheme = /^[a-z][a-z\d+.-]*:/i.exec(href.replaceAll(' ', ''))?.[0];
  if (scheme && !/^(?:https?|mailto|tel):$/i.test(scheme)) return false;
  try {
    const url = new URL(href, 'https://document.invalid/');
    return ['https:', 'http:', 'mailto:', 'tel:'].includes(url.protocol);
  } catch {
    return false;
  }
}
