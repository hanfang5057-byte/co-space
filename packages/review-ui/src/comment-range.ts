/**
 * DOM-free normalization of comment anchors: locating a quoted phrase in the
 * Markdown source and trimming/repairing a source range before it is stored.
 * Kept isolated from the browser so these rules can be unit tested directly.
 */

/**
 * Find every non-overlapping occurrence of a quote in the source content.
 * @param {unknown} content - Markdown source text.
 * @param {unknown} quote - Exact phrase to locate.
 * @returns {number[]} UTF-16 start offsets, in source order.
 */
export function quoteOffsets(content: unknown, quote: unknown): number[] {
  if (typeof content !== 'string' || typeof quote !== 'string' || quote === '') return [];
  const offsets = [];
  for (
    let offset = content.indexOf(quote);
    offset >= 0;
    offset = content.indexOf(quote, offset + quote.length)
  )
    offsets.push(offset);
  return offsets;
}

/**
 * Resolve one occurrence of a quote to an inclusive-exclusive source range.
 * @param {unknown} content - Markdown source text.
 * @param {unknown} quote - Exact phrase to locate.
 * @param {number|null} occurrenceIndex - Zero-based occurrence; null means the first one.
 * @returns {{from: number, to: number}|null} Resolved range, or null when not found.
 */
export function quoteOccurrenceRange(
  content: string,
  quote: string,
  occurrenceIndex: unknown = null,
) {
  const offsets = quoteOffsets(content, quote);
  let at;
  if (occurrenceIndex === null) at = offsets[0];
  else if (
    typeof occurrenceIndex !== 'number' ||
    !Number.isInteger(occurrenceIndex) ||
    occurrenceIndex < 0 ||
    occurrenceIndex >= offsets.length
  )
    return null;
  else at = offsets[occurrenceIndex];
  if (at === undefined) return null;
  return { from: at, to: at + quote.length };
}

/**
 * Trim surrounding whitespace and reject ranges that split a surrogate pair.
 * @param {unknown} content - Markdown source text.
 * @param {unknown} from - Inclusive UTF-16 source offset.
 * @param {unknown} to - Exclusive UTF-16 source offset.
 * @returns {{from: number, to: number}|null} Normalized range, or null when invalid.
 */
export function normalizeCommentRange(content: unknown, from: unknown, to: unknown) {
  if (typeof content !== 'string' || content === '') return null;
  if (
    typeof from !== 'number' ||
    typeof to !== 'number' ||
    !Number.isInteger(from) ||
    !Number.isInteger(to)
  )
    return null;
  let start: number = from,
    end: number = to;
  if (start > end) [start, end] = [end, start];
  const raw = content.slice(start, end);
  const leading = raw.length - raw.trimStart().length;
  const trailing = raw.length - raw.trimEnd().length;
  start += leading;
  end -= trailing;
  if (start >= end) return null;
  if (
    start > 0 &&
    content.charCodeAt(start - 1) >= 0xd800 &&
    content.charCodeAt(start - 1) <= 0xdbff &&
    content.charCodeAt(start) >= 0xdc00 &&
    content.charCodeAt(start) <= 0xdfff
  )
    return null;
  if (
    end < content.length &&
    content.charCodeAt(end - 1) >= 0xd800 &&
    content.charCodeAt(end - 1) <= 0xdbff &&
    content.charCodeAt(end) >= 0xdc00 &&
    content.charCodeAt(end) <= 0xdfff
  )
    return null;
  return { from: start, to: end };
}
