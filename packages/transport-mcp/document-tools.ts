import MarkdownIt from 'markdown-it';
import { createHash } from 'node:crypto';

const markdown = new MarkdownIt('commonmark');
const fail = (code: string, message: string, details?: unknown): never => {
  throw Object.assign(new Error(message), { code, details });
};
const hash = (value: unknown): string =>
  createHash('sha256').update(JSON.stringify(value)).digest('hex');
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const boundary = (text: string, position: number): boolean =>
  position === 0 ||
  position === text.length ||
  !(
    text.charCodeAt(position - 1) >= 0xd800 &&
    text.charCodeAt(position - 1) <= 0xdbff &&
    text.charCodeAt(position) >= 0xdc00 &&
    text.charCodeAt(position) <= 0xdfff
  );

export function requireVersion(document: { version: number }, version: number): void {
  if (document.version !== version)
    fail('VERSION_CONFLICT', 'Document changed; read it again', {
      currentVersion: document.version,
    });
}

export function page<T>(
  items: T[],
  { limit = 50, cursor }: { limit?: number; cursor?: string } = {},
  identity: unknown = null,
): { items: T[]; nextCursor?: string } {
  const fingerprint = hash(identity);
  let offset = 0;
  if (cursor) {
    let state: unknown;
    try {
      state = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    } catch {
      fail('INVALID_CURSOR', 'Invalid pagination cursor');
    }
    const stateRecord = isRecord(state)
      ? state
      : fail('INVALID_CURSOR', 'Invalid pagination cursor');
    const parsedOffset = stateRecord.offset;
    if (stateRecord.fingerprint !== fingerprint)
      fail('INVALID_CURSOR', 'Pagination cursor is stale or invalid');
    const validOffset =
      typeof parsedOffset === 'number' &&
      Number.isSafeInteger(parsedOffset) &&
      parsedOffset >= 0 &&
      parsedOffset <= items.length
        ? parsedOffset
        : fail('INVALID_CURSOR', 'Pagination cursor is stale or invalid');
    offset = validOffset;
  }
  const result = items.slice(offset, offset + limit);
  const next = offset + result.length;
  return {
    items: result,
    ...(next < items.length
      ? {
          nextCursor: Buffer.from(JSON.stringify({ fingerprint, offset: next })).toString(
            'base64url',
          ),
        }
      : {}),
  };
}

export function outline(content: string) {
  const offsets = [0];
  for (let i = 0; i < content.length; i++) if (content[i] === '\n') offsets.push(i + 1);
  const tokens = markdown.parse(content, {});
  const headings = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token) continue;
    if (token.type !== 'heading_open' || !token.map) continue;
    const [start, end] = token.map;
    headings.push({
      title: tokens[i + 1]?.content || '',
      level: Number(token.tag.slice(1)),
      from: offsets[start] ?? content.length,
      headingTo: offsets[end] ?? content.length,
    });
  }
  const nextAtOrAbove = Array(headings.length).fill(content.length);
  const stack = [];
  for (let index = headings.length - 1; index >= 0; index -= 1) {
    const heading = headings[index];
    if (!heading) continue;
    while (stack.length) {
      const parentIndex = stack[stack.length - 1];
      const parent = parentIndex === undefined ? undefined : headings[parentIndex];
      if (!parent || parent.level <= heading.level) break;
      stack.pop();
    }
    if (stack.length) {
      const parentIndex = stack[stack.length - 1];
      const parent = parentIndex === undefined ? undefined : headings[parentIndex];
      if (parent) nextAtOrAbove[index] = parent.from;
    }
    stack.push(index);
  }
  return headings.map((heading, index) => ({ ...heading, to: nextAtOrAbove[index] }));
}

export function readRange(content: string, from: number, to: number): string {
  if (to < from || to > content.length || !boundary(content, from) || !boundary(content, to))
    fail('INVALID_RANGE', 'Invalid UTF-16 range');
  if (to - from > 100_000) fail('LIMIT_EXCEEDED', 'Range exceeds 100000 UTF-16 code units');
  return content.slice(from, to);
}

export function findMatches(
  content: string,
  query: string,
  caseSensitive: boolean,
  { limit = 100, cursor = 0 }: { limit?: number; cursor?: number } = {},
) {
  // Match original text so positions remain valid when Unicode case folding expands.
  const escape = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const expression = new RegExp(escape, caseSensitive ? 'gu' : 'giu');
  const matches = [];
  expression.lastIndex = cursor;
  let nextCursor = null;
  for (const match of content.matchAll(expression)) {
    const from = match.index;
    const to = from + match[0].length;
    let contextFrom = Math.max(0, from - 80),
      contextTo = Math.min(content.length, to + 80);
    if (!boundary(content, contextFrom)) contextFrom--;
    if (!boundary(content, contextTo)) contextTo++;
    matches.push({
      from,
      to,
      text: match[0],
      contextFrom,
      contextTo,
      context: content.slice(contextFrom, contextTo),
    });
    if (matches.length >= limit) {
      nextCursor = match.index + match[0].length;
      break;
    }
  }
  return { items: matches, nextCursor };
}
