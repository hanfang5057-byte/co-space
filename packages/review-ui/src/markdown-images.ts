import MarkdownIt from 'markdown-it';
import { parseImageAssetReference } from '@cospace/adapter-contract';

const markdown = new MarkdownIt({ html: false, linkify: false, breaks: false });

/** Managed image references in source order, ignoring code examples and links. */
export function collectImageAssetReferences(source: string): string[] {
  const found = new Set<string>();
  for (const token of markdown.parse(String(source ?? ''), {})) {
    if (token.type !== 'inline') continue;
    for (const child of token.children ?? []) {
      if (child.type !== 'image') continue;
      const src = child.attrGet('src');
      if (typeof src === 'string' && parseImageAssetReference(src)) found.add(src);
    }
  }
  return [...found];
}
