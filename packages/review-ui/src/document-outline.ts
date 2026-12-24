import MarkdownIt from 'markdown-it';

type Token = ReturnType<InstanceType<typeof MarkdownIt>['parse']>[number];
type HeadingLevel = 1 | 2 | 3 | 4 | 5 | 6;

const markdown = new MarkdownIt({ html: false, linkify: false, breaks: false });

export interface DocumentOutlineHeading {
  /** Zero-based order among every rendered heading, including empty ones. */
  index: number;
  level: HeadingLevel;
  text: string;
  /** UTF-16 offset of the heading line in the accepted/draft Markdown source. */
  from: number;
}

/** Read headings from the exact review projection that is currently rendered. */
export function extractRenderedDocumentOutline(root: ParentNode | null): DocumentOutlineHeading[] {
  if (!root) return [];
  return Array.from(root.querySelectorAll<HTMLElement>('h1,h2,h3,h4,h5,h6')).map(
    (element, index) => ({
      index,
      level: Number(element.tagName.slice(1)) as HeadingLevel,
      text: (element.textContent ?? '').replace(/\s+/g, ' ').trim(),
      from: 0,
    }),
  );
}

function plainHeadingText(tokens: Token[] | null): string {
  let text = '';
  for (const token of tokens ?? []) {
    if (token.type === 'text' || token.type === 'code_inline') text += token.content;
    else if (token.type === 'image') text += token.content;
    else if (token.type === 'softbreak' || token.type === 'hardbreak') text += ' ';
  }
  return text.replace(/\s+/g, ' ').trim();
}

function lineOffsets(source: string): number[] {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1)
    if (source.charCodeAt(index) === 10) starts.push(index + 1);
  return starts;
}

/**
 * Derive the navigation outline from the Markdown that is currently visible.
 * Headings inside fenced code are not tokens, so they cannot leak into the UI.
 */
export function extractDocumentOutline(source: string): DocumentOutlineHeading[] {
  const text = String(source ?? '');
  const starts = lineOffsets(text);
  const tokens = markdown.parse(text, {});
  const headings: DocumentOutlineHeading[] = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token.type !== 'heading_open') continue;
    const level = Number(token.tag.slice(1));
    if (!Number.isInteger(level) || level < 1 || level > 6) continue;
    const inline = tokens[index + 1];
    const line = token.map?.[0] ?? 0;
    headings.push({
      index: headings.length,
      level: level as HeadingLevel,
      text: plainHeadingText(inline?.children ?? null),
      from: starts[line] ?? text.length,
    });
  }
  return headings;
}
