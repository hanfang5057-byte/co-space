import type { Token } from 'markdown-it';

type DecodeEntity = (entity: string) => string;

export interface SourceRange {
  from: number;
  to: number;
}

export type TextRun = SourceRange & { text: string };

export type SpaceToken = Token & {
  meta:
    | (Record<string, unknown> & {
        spaceSrc?: SourceRange;
        spaceRuns?: TextRun[];
        spaceLines?: TextRun[];
        spaceBlockRange?: SourceRange;
        spaceBeforeHtml?: string;
        spaceAfterHtml?: string;
        spaceAfterCodeHtml?: string;
        spaceAutolink?: boolean;
        spaceLinkOpen?: number;
        spaceTaskChecked?: boolean;
      })
    | null;
  children: Token[] | null;
};

export interface SpaceMeta {
  spaceSrc?: SourceRange;
  spaceRuns?: TextRun[];
  spaceLines?: TextRun[];
  spaceBlockRange?: SourceRange;
  spaceBeforeHtml?: string;
  spaceAfterHtml?: string;
  spaceAfterCodeHtml?: string;
  spaceAutolink?: boolean;
  spaceLinkOpen?: number;
  spaceTaskChecked?: boolean;
}

export const spaceMeta = (token: Token): SpaceMeta => (token.meta ?? {}) as SpaceMeta;

export function requiredAt<T>(items: ArrayLike<T>, index: number): T {
  const item = items[index];
  if (item === undefined) throw new RangeError(`Expected an item at index ${index}.`);
  return item;
}

/**
 * Match one rendered text token back onto the Markdown source.
 *
 * Markdown-it normalises entities and backslash escapes in text tokens, so the
 * rendered string is not always byte-identical to the source. Walk both strings
 * and return runs whose rendered text maps to an exact source range. Plain runs
 * stay merged so a DOM text offset inside a run maps 1:1 to a source offset;
 * entity/escape runs carry their whole source construct.
 * @param {string} source - complete Markdown source.
 * @param {number} start - source offset to begin searching from.
 * @param {string} rendered - decoded text emitted by markdown-it.
 * @returns {{runs: Array<{text: string, from: number, to: number}>, end: number}|null}
 */
function matchText(
  decodeEntity: DecodeEntity,
  source: string,
  start: number,
  rendered: string,
): { runs: TextRun[]; end: number } | null {
  if (!rendered) return { runs: [], end: start };
  let cursor = start;
  let index = 0;
  let plain: TextRun | null = null;
  const runs: TextRun[] = [];
  const pushPlain = (character: string, from: number, to: number) => {
    if (plain && plain.to === from) {
      plain.text += character;
      plain.to = to;
    } else {
      plain = { text: character, from, to };
      runs.push(plain);
    }
  };
  while (index < rendered.length) {
    const character = rendered[index];
    if (character === undefined) return null;
    if (source[cursor] === '&') {
      const semi = source.indexOf(';', cursor + 1);
      if (semi > cursor && semi - cursor <= 32) {
        const decoded = decodeEntity(source.slice(cursor, semi + 1));
        if (
          decoded &&
          decoded !== source.slice(cursor, semi + 1) &&
          rendered.startsWith(decoded, index)
        ) {
          runs.push({ text: decoded, from: cursor, to: semi + 1 });
          plain = null;
          cursor = semi + 1;
          index += decoded.length;
          continue;
        }
      }
    }
    if (
      source[cursor] === '\\' &&
      cursor + 1 < source.length &&
      source.charAt(cursor + 1) === character
    ) {
      runs.push({ text: character, from: cursor, to: cursor + 2 });
      plain = null;
      cursor += 2;
      index += 1;
      continue;
    }
    if (source.charAt(cursor) === character) {
      pushPlain(character, cursor, cursor + 1);
      cursor += 1;
      index += 1;
      continue;
    }
    return null;
  }
  return { runs, end: cursor };
}

/** Skip inline syntax only when the rendered text maps exactly to source. */
function findTextMatch(
  decodeEntity: DecodeEntity,
  source: string,
  start: number,
  rendered: string,
) {
  const direct = matchText(decodeEntity, source, start, rendered);
  if (direct) return direct;
  for (let position = start + 1; position < source.length; position += 1) {
    if (
      source[position] !== rendered.charAt(0) &&
      source[position] !== '&' &&
      source[position] !== '\\'
    )
      continue;
    const matched = matchText(decodeEntity, source, position, rendered);
    if (matched) return matched;
  }
  return null;
}

export function findMatchingMarkdownBracket(source: string, openIndex: number): number {
  let depth = 0;
  let codeTicks = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    if (source[index] === '\\') {
      index += 1;
      continue;
    }
    if (source[index] === '`') {
      let end = index;
      while (source[end + 1] === '`') end += 1;
      const run = end - index + 1;
      if (!codeTicks) codeTicks = run;
      else if (codeTicks === run) codeTicks = 0;
      index = end;
      continue;
    }
    if (codeTicks) continue;
    if (source[index] === '[') depth += 1;
    if (source[index] === ']' && --depth === 0) return index;
  }
  return -1;
}

function findMatchingMarkdownParen(source: string, openIndex: number): number {
  let depth = 0;
  let codeTicks = 0;
  for (let index = openIndex; index < source.length; index += 1) {
    if (source[index] === '\\') {
      index += 1;
      continue;
    }
    if (source[index] === '`') {
      let end = index;
      while (source[end + 1] === '`') end += 1;
      const run = end - index + 1;
      if (!codeTicks) codeTicks = run;
      else if (codeTicks === run) codeTicks = 0;
      index = end;
      continue;
    }
    if (codeTicks) continue;
    if (source[index] === '(') depth += 1;
    if (source[index] === ')' && --depth === 0) return index;
  }
  return -1;
}

function lineStartOffsets(source: string): number[] {
  const starts = [0];
  for (let index = 0; index < source.length; index += 1)
    if (source[index] === '\n') starts.push(index + 1);
  return starts;
}

function fenceSource(token: Token, source: string, starts: number[]): SourceRange | null {
  if (!token.map) return null;
  const lineStart = starts[token.map[0]];
  if (lineStart === undefined || !Number.isInteger(lineStart)) return null;
  const firstBreak = source.indexOf('\n', lineStart);
  if (firstBreak < 0) return null;
  const codeStart = firstBreak + 1;
  if (source.slice(codeStart, codeStart + token.content.length) === token.content)
    return { from: codeStart, to: codeStart + token.content.length };
  const at = source.indexOf(token.content, lineStart);
  return at < 0 ? null : { from: at, to: at + token.content.length };
}

function codeBlockLines(token: Token, source: string, starts: number[]): TextRun[] | null {
  if (!token.map) return null;
  const parts = token.content.match(/[^\n]*\n|[^\n]+$/g);
  if (!parts) return null;
  const lines = [];
  for (let index = 0; index < parts.length; index += 1) {
    const lineStart = starts[token.map[0] + index];
    if (lineStart === undefined || !Number.isInteger(lineStart)) return null;
    const lineEnd = source.indexOf('\n', lineStart);
    const sourceLine = source.slice(lineStart, lineEnd < 0 ? source.length : lineEnd);
    const part = parts[index];
    if (part === undefined) return null;
    const body = part.endsWith('\n') ? part.slice(0, -1) : part;
    if (!body) {
      if (lineEnd < 0) return null;
      lines.push({ from: lineStart, to: lineStart + 1, text: '\n' });
      continue;
    }
    const at = sourceLine.indexOf(body);
    if (at < 0) return null;
    const from = lineStart + at;
    const to = from + part.length;
    if (source.slice(from, to) !== part) return null;
    lines.push({ from, to, text: part });
  }
  return lines;
}

function annotateInline(
  decodeEntity: DecodeEntity,
  token: SpaceToken,
  source: string,
  cursor: number,
): number {
  let position = cursor;
  const children = (token.children || []) as SpaceToken[];
  const links: SpaceToken[] = [];
  for (const child of children) {
    switch (child.type) {
      case 'text': {
        const matched = findTextMatch(decodeEntity, source, position, child.content);
        if (matched) {
          if (matched.runs.length) child.meta = { ...(child.meta || {}), spaceRuns: matched.runs };
          position = matched.end;
        }
        break;
      }
      case 'code_inline': {
        const marker = child.markup || '`';
        const open = source.indexOf(marker, position);
        if (open < 0) break;
        const from = open + marker.length;
        const to = from + child.content.length;
        if (source.slice(from, to) === child.content) {
          child.meta = { ...(child.meta || {}), spaceSrc: { from, to } };
          position = to;
          if (source.slice(position, position + marker.length) === marker)
            position += marker.length;
        } else {
          const at = source.indexOf(child.content, open + marker.length);
          if (at >= 0) {
            child.meta = {
              ...(child.meta || {}),
              spaceSrc: { from: at, to: at + child.content.length },
            };
            position = at + child.content.length;
          }
        }
        break;
      }
      case 'image': {
        const open = source.indexOf('![', position);
        if (open < 0) break;
        const labelClose = findMatchingMarkdownBracket(source, open + 1);
        const destinationOpen =
          labelClose >= 0 && source[labelClose + 1] === '(' ? labelClose + 1 : -1;
        const referenceOpen =
          labelClose >= 0 && source[labelClose + 1] === '[' ? labelClose + 1 : -1;
        const referenceClose =
          referenceOpen >= 0 ? findMatchingMarkdownBracket(source, referenceOpen) : -1;
        const close =
          destinationOpen >= 0
            ? findMatchingMarkdownParen(source, destinationOpen)
            : referenceClose >= 0
              ? referenceClose
              : labelClose;
        if (close >= 0) position = close + 1;
        break;
      }
      case 'link_open': {
        const autolink = child.markup === 'autolink';
        const open = source.indexOf(autolink ? '<' : '[', position);
        child.meta = { ...(child.meta || {}), spaceAutolink: autolink, spaceLinkOpen: open };
        links.push(child);
        break;
      }
      case 'link_close': {
        const opening = links.pop();
        const autolink = opening?.meta?.spaceAutolink;
        if (autolink) {
          if (source[position] === '>') position += 1;
          break;
        }
        const open = opening?.meta?.spaceLinkOpen ?? -1;
        const close = open >= 0 ? findMatchingMarkdownBracket(source, open) : -1;
        if (close < 0) break;
        if (source[close + 1] === '(') {
          const end = findMatchingMarkdownParen(source, close + 1);
          position = end >= 0 ? end + 1 : close + 1;
        } else if (source[close + 1] === '[') {
          const end = findMatchingMarkdownBracket(source, close + 1);
          position = end >= 0 ? end + 1 : close + 1;
        } else {
          position = close + 1;
        }
        break;
      }
      case 'softbreak':
      case 'hardbreak': {
        const end = source.indexOf('\n', position);
        if (end >= 0) position = end + 1;
        break;
      }
      case 'html_inline':
        position += child.content.length;
        break;
      default:
        break;
    }
  }
  return position;
}

export function annotateTokens(
  tokens: SpaceToken[],
  source: string,
  decodeEntity: DecodeEntity,
): void {
  const starts = lineStartOffsets(source);
  let cursor = 0;
  for (const token of tokens) {
    if (token.map) {
      token.meta = {
        ...(token.meta || {}),
        spaceBlockRange: {
          from: requiredAt(starts, token.map[0]),
          to: starts[token.map[1]] ?? source.length,
        },
      };
    }
    if (token.type === 'inline') {
      if (token.map) {
        const lineStart = starts[token.map[0]];
        if (lineStart !== undefined && Number.isInteger(lineStart))
          cursor = Math.max(cursor, lineStart);
      }
      cursor = annotateInline(decodeEntity, token, source, cursor);
    } else if (token.type === 'fence') {
      const range = fenceSource(token, source, starts);
      if (range) {
        token.meta = { ...(token.meta || {}), spaceSrc: range };
        cursor = Math.max(cursor, range.to);
        const closing = source.indexOf('\n', range.to);
        if (closing >= 0) cursor = Math.max(cursor, closing + 1);
      }
    } else if (token.type === 'code_block') {
      const lines = codeBlockLines(token, source, starts);
      if (lines?.length) {
        token.meta = { ...(token.meta || {}), spaceLines: lines };
        cursor = Math.max(cursor, requiredAt(lines, lines.length - 1).to);
      }
    }
  }
}
