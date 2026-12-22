/**
 * UI-side copy of the document-title rules used before a rename is submitted.
 * The review core owns the authoritative validation at the write boundary; the
 * shared UI may not import the core at runtime, so the same pure rule lives
 * here to preview exactly what will change and to reject overlong input early.
 */
export const MAX_DOCUMENT_TITLE_LENGTH = 100;

const fail = (code: string, message: string): never => {
  throw Object.assign(new Error(message), { code, faultDomain: 'core' });
};

export function validateDocumentTitle(title: unknown): string {
  if (typeof title !== 'string') return fail('INVALID_INPUT', 'Title must be text');
  const value = title.trim();
  if (!value) fail('INVALID_INPUT', 'Title must be non-empty');
  if ([...value].length > MAX_DOCUMENT_TITLE_LENGTH)
    fail('TITLE_TOO_LONG', `Title must be ${MAX_DOCUMENT_TITLE_LENGTH} characters or fewer`);
  return value;
}

export interface DocumentTitleRange {
  from: number;
  to: number;
  title: string;
}

export function findDocumentTitle(content: string): DocumentTitleRange | null {
  if (typeof content !== 'string') fail('UNSUPPORTED_SCHEMA', 'Document content must be text');
  let index = content.charCodeAt(0) === 0xfeff ? 1 : 0;
  while (index < content.length) {
    const newline = content.indexOf('\n', index);
    const lineEnd = newline === -1 ? content.length : newline;
    const raw = content.slice(index, lineEnd);
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.trim() !== '') {
      const match = /^ {0,3}(#)[ \t]+(.+)$/.exec(line);
      if (!match) return null;
      const title = match[2]!.replace(/[ \t]+#+[ \t]*$/, '').trim();
      if (!title) return null;
      return { from: index + line.indexOf('#'), to: index + line.length, title };
    }
    if (newline === -1) break;
    index = newline + 1;
  }
  return null;
}

export function renameDocumentTitle(content: string, title: unknown): string {
  if (typeof content !== 'string') fail('UNSUPPORTED_SCHEMA', 'Document content must be text');
  const value = validateDocumentTitle(title);
  const range = findDocumentTitle(content);
  if (range) return content.slice(0, range.from) + `# ${value}` + content.slice(range.to);
  if (content.charCodeAt(0) === 0xfeff) return `\uFEFF# ${value}\n\n${content.slice(1)}`;
  return `# ${value}\n\n${content}`;
}
