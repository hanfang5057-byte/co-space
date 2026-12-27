import { gzipSync } from 'node:zlib';

const BLOCK = 512;

/** Build one ustar header block with a correct checksum. */
function header(name: string, size: number, type = '0', mode = 0o644) {
  const block = Buffer.alloc(BLOCK);
  block.write(name, 0, 100, 'latin1');
  block.write(`${mode.toString(8).padStart(7, '0')}\0`, 100, 'latin1');
  block.write('0000000\0', 108, 'latin1');
  block.write('0000000\0', 116, 'latin1');
  block.write(`${size.toString(8).padStart(11, '0')}\0`, 124, 'latin1');
  block.write('00000000000\0', 136, 'latin1');
  block.write('        ', 148, 'latin1');
  block.write(type, 156, 'latin1');
  block.write('ustar\0', 257, 'latin1');
  block.write('00', 263, 'latin1');
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return block;
}

/** Raw tar stream; `terminator` lets a test omit the two zero blocks. */
export function tarStream(
  files: Record<string, string>,
  { terminator = true }: { terminator?: boolean } = {},
) {
  const parts = [];
  for (const [name, content] of Object.entries(files)) {
    const data = Buffer.from(content);
    parts.push(
      header(name, data.length),
      data,
      Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK),
    );
  }
  if (terminator) parts.push(Buffer.alloc(BLOCK * 2));
  return Buffer.concat(parts);
}

export function archiveFromEntries(
  entries: readonly {
    name: string;
    content?: string;
    type?: string;
    mode?: number;
    modeOnly?: boolean;
  }[],
) {
  const parts = [];
  for (const entry of entries) {
    if (entry.modeOnly) {
      const block = header(entry.name, 0, entry.type ?? '0', entry.mode ?? 0o755);
      parts.push(block);
      continue;
    }
    const data = Buffer.from(entry.content ?? '');
    parts.push(
      header(entry.name, data.length, entry.type ?? '0', entry.mode ?? 0o755),
      data,
      Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK),
    );
  }
  if (!entries.some((entry) => entry.modeOnly)) parts.push(Buffer.alloc(BLOCK * 2));
  return gzipSync(Buffer.concat(parts));
}
