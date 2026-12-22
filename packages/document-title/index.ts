/** One host-neutral, round-trippable document title contract. */

export const MAX_DOCUMENT_TITLE_LENGTH = 100;

const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code, faultDomain: 'core' });
};

/**
 * A title is a single line of plain text. Leading/trailing whitespace is
 * trimmed; line breaks and overlong names are rejected before any write.
 */
export function validateDocumentTitle(title: unknown): string {
  if (typeof title !== 'string') return fail('INVALID_INPUT', 'Title must be text');
  if (/[\r\n\u2028\u2029]/u.test(title))
    fail('TITLE_INVALID', 'Title must be a single line of plain text');
  const value = title.trim();
  if (!value) fail('INVALID_INPUT', 'Title must be non-empty');
  if ([...value].length > MAX_DOCUMENT_TITLE_LENGTH)
    fail('TITLE_TOO_LONG', `Title must be ${MAX_DOCUMENT_TITLE_LENGTH} characters or fewer`);
  return value;
}

const ASCII_PUNCTUATION = new Set('!"#$%&\'()*+,-./:;<=>?@[\\]^_`{|}~');

/**
 * Encode a plain-text title name as Markdown heading source that the shared
 * editor round-trips. Only the forms that Markdown would reinterpret need
 * escaping: backslashes, tildes, and a trailing closing-hash sequence.
 */
export function encodeDocumentTitle(value: string): string {
  let encoded = '';
  for (const char of value) {
    if (char === '\\') encoded += '\\\\';
    else if (char === '~') encoded += '\\~';
    else encoded += char;
  }
  if (encoded.endsWith('#')) encoded = `${encoded.slice(0, -1)}\\#`;
  return encoded;
}

/** Decode Markdown backslash escapes in a heading source back to plain text. */
export function decodeDocumentTitle(source: string): string {
  let decoded = '';
  for (let index = 0; index < source.length; index += 1) {
    const char = source[index]!;
    if (char === '\\' && index + 1 < source.length && ASCII_PUNCTUATION.has(source[index + 1]!)) {
      decoded += source[index + 1]!;
      index += 1;
    } else decoded += char;
  }
  return decoded;
}

export interface DocumentTitleRange {
  /** UTF-16 offset of the `#` that starts the explicit document title. */
  from: number;
  /** UTF-16 offset just past the title line (before its newline). */
  to: number;
  title: string;
}

/**
 * Locate an explicit document title: the first non-empty line, when it is an
 * ATX level-one heading. The heading text is the title name verbatim (apart
 * from outer whitespace); Markdown characters are not stripped.
 */
export function findDocumentTitle(content: string): DocumentTitleRange | null {
  if (typeof content !== 'string') fail('UNSUPPORTED_SCHEMA', 'Document content must be text');
  let index = content.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (index < content.length) {
    const newline = content.indexOf('\n', index);
    const lineEnd = newline === -1 ? content.length : newline;
    const raw = content.slice(index, lineEnd);
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() !== '') {
      const match = /^ {0,3}(#)[ \t]+(.*)$/.exec(line);
      if (!match) return null;
      const title = decodeDocumentTitle(match[2]!.trim());
      if (!title) return null;
      return { from: index + line.indexOf('#'), to: index + line.length, title };
    }
    if (newline === -1) break;
    index = newline + 1;
  }
  return null;
}

/**
 * Rename a document by changing only its explicit leading title. When the
 * document has no explicit title, a new title is added above the unchanged
 * content; section headings and examples inside code are never rewritten.
 */
export function renameDocumentTitle(content: string, title: unknown): string {
  if (typeof content !== 'string') fail('UNSUPPORTED_SCHEMA', 'Document content must be text');
  const value = validateDocumentTitle(title);
  const range = findDocumentTitle(content);
  const encoded = encodeDocumentTitle(value);
  if (range) return content.slice(0, range.from) + `# ${encoded}` + content.slice(range.to);
  if (content.charCodeAt(0) === 0xfeff) return `\uFEFF# ${encoded}\n\n${content.slice(1)}`;
  return `# ${encoded}\n\n${content}`;
}

/** Display title; explicit titles round-trip their plain-text name verbatim. */
export function documentTitle(content: string, fallback = 'Untitled document'): string {
  if (typeof content !== 'string') fail('UNSUPPORTED_SCHEMA', 'Document content must be text');
  const explicit = findDocumentTitle(content)?.title;
  if (explicit !== undefined)
    return [...explicit].slice(0, MAX_DOCUMENT_TITLE_LENGTH).join('') || fallback;
  const raw =
    content.match(/^#{1,6}\s+(.+)$/m)?.[1] || content.trim().split(/\r?\n/)[0] || fallback;
  const clean = raw.replace(/[*_`~\[\]#>]/g, '');
  return [...clean].slice(0, MAX_DOCUMENT_TITLE_LENGTH).join('') || fallback;
}
