import type { SpaceAdapter } from './space-adapter.ts';

export type DocumentLinkParser = NonNullable<SpaceAdapter['navigation']>['parseDocumentLink'];

type MarkdownLink =
  | { kind: 'web'; href: string }
  | { kind: 'document'; href: string; documentId: string }
  | { kind: 'blocked' };

const blocked = { kind: 'blocked' } as const;

// Preserve references verbatim. A fixed base is used for validation only.
// Actual relative navigation requires a usable base URL in the current host.
export function classifyLink(value: string, parseDocumentLink?: DocumentLinkParser): MarkdownLink {
  const href = value.trim();
  if (!href || /[\u007f-\u00a0\u200b-\u200d\u2028\u2029\ufeff]/u.test(href)) return blocked;
  for (const char of href) if (char.charCodeAt(0) < 32) return blocked;
  const scheme = /^[a-z][a-z\d+.-]*:/i.exec(href.replaceAll(' ', ''))?.[0];
  if (scheme && !/^(?:https?|mailto|tel):$/i.test(scheme)) {
    // Host recognition is only for resource addresses, never executable or local URL schemes.
    if (
      !parseDocumentLink ||
      !/^[a-z][a-z\d+.-]*:\/\/[^/\s]+/i.test(href) ||
      /^(?:javascript|data|vbscript|file|blob|filesystem|about|chrome|chrome-extension|intent):$/i.test(
        scheme,
      )
    )
      return blocked;
    const documentId = parseDocumentLink(href);
    return documentId ? { kind: 'document', href, documentId } : blocked;
  }
  try {
    const url = new URL(href, 'https://document.invalid/');
    return ['https:', 'http:', 'mailto:', 'tel:'].includes(url.protocol)
      ? { kind: 'web', href }
      : blocked;
  } catch {
    return blocked;
  }
}
