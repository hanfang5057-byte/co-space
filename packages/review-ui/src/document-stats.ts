import MarkdownIt from 'markdown-it';

type Token = ReturnType<InstanceType<typeof MarkdownIt>['parse']>[number];

const markdown = new MarkdownIt({ html: false, linkify: true, breaks: false });
const hanCharacter = /\p{Script=Han}/gu;
const word = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;

export interface DocumentWordCount {
  total: number;
  han: number;
  latin: number;
}

function countText(text: string): { han: number; latin: number } {
  const han = text.match(hanCharacter)?.length ?? 0;
  const latin = text.replace(hanCharacter, ' ').match(word)?.length ?? 0;
  return { han, latin };
}

function countInline(tokens: Token[] | null, totals: { han: number; latin: number }): void {
  if (!tokens) return;
  const links: Array<string | null> = [];
  for (const token of tokens) {
    if (token.type === 'link_open') {
      const href = token.attrGet('href');
      links.push(href == null ? null : String(href));
      continue;
    }
    if (token.type === 'link_close') {
      links.pop();
      continue;
    }
    if (token.type === 'text' || token.type === 'code_inline') {
      const href = links.at(-1);
      // A bare autolink displays the URL as its own label. URLs are not prose,
      // while the visible label of an ordinary Markdown link still counts.
      if (href && token.content.trim() === href) continue;
      const counted = countText(token.content);
      totals.han += counted.han;
      totals.latin += counted.latin;
    }
    // Images are represented by an image token; their alt text is metadata,
    // not prose, so it is intentionally skipped.
  }
}

/**
 * Count words in the current Markdown body.
 *
 * Chinese ideographs count one each, other letter/digit runs count one per
 * word. Markdown punctuation, link destinations, image alt text and raw HTML
 * do not count. Headings, list content, tables, inline code and code blocks do.
 */
export function countDocumentWords(source: string): DocumentWordCount {
  const totals = { han: 0, latin: 0 };
  for (const token of markdown.parse(String(source ?? ''), {})) {
    if (token.type === 'inline') countInline(token.children, totals);
    else if (token.type === 'fence' || token.type === 'code_block') {
      const counted = countText(token.content);
      totals.han += counted.han;
      totals.latin += counted.latin;
    }
  }
  return { total: totals.han + totals.latin, ...totals };
}
