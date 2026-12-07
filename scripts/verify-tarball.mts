/**
 * Structural validation for tarballs we publish.
 *
 * Every other release check is blind to a truncated archive. `npm pack` writes
 * the bytes, the registry stores exactly those bytes, `dist.integrity` matches
 * them, and the publish workflow's integrity comparison therefore converges on
 * a broken release. The defect only surfaces later, on a user's machine, as
 * pnpm's `ERR_PNPM_TARBALL_EXTRACT: Unexpected end of TAR archive at offset N`.
 *
 * `dsh-plugin-space@0.0.0-stage` shipped exactly that way: a 364-byte tarball
 * whose tar stream stopped after 2560 bytes with no end-of-archive terminator.
 *
 * This module validates the container itself: gzip framing, 512-byte block
 * alignment, per-header checksums, entry bounds, and the two zero blocks that
 * mark end of archive.
 */
import { gunzipSync } from 'node:zlib';

const BLOCK = 512;

function byteAt(buffer: Buffer, offset: number): number {
  const value = buffer[offset];
  if (value === undefined) throw new RangeError(`Archive byte ${offset} is out of bounds.`);
  return value;
}
const MIN_TERMINATOR = BLOCK * 2;

/** Read an octal header field, tolerating the trailing NUL/space padding that tar writers use. */
function parseOctal(buffer: Buffer, offset: number, length: number, label: string): number {
  const field = buffer.subarray(offset, offset + length);
  const text = field
    .toString('latin1')
    .replace(/\0[\s\S]*$/, '')
    .trim();
  if (text === '') return 0;
  if (!/^[0-7]+$/.test(text)) {
    throw new Error(
      `${label}: malformed octal field at header offset ${offset} (${JSON.stringify(text)})`,
    );
  }
  return Number.parseInt(text, 8);
}

function isZeroBlock(buffer: Buffer, offset: number): boolean {
  for (let index = offset; index < offset + BLOCK; index += 1) {
    if (buffer[index] !== 0) return false;
  }
  return true;
}

/** POSIX header checksum: the checksum field itself counts as spaces. */
function unsignedChecksum(buffer: Buffer, offset: number): number {
  let sum = 0;
  for (let index = 0; index < BLOCK; index += 1) {
    sum += index >= 148 && index < 156 ? 0x20 : byteAt(buffer, offset + index);
  }
  return sum;
}

/** Historic writers summed signed bytes; accept that variant rather than reject a readable archive. */
function signedChecksum(buffer: Buffer, offset: number): number {
  let sum = 0;
  for (let index = 0; index < BLOCK; index += 1) {
    if (index >= 148 && index < 156) {
      sum += 0x20;
      continue;
    }
    const value = byteAt(buffer, offset + index);
    sum += value > 127 ? value - 256 : value;
  }
  return sum;
}

/**
 * Validate one gzip-compressed tar archive.
 *
 * @param {Buffer} bytes raw `.tgz` contents
 * @param {string} [label] archive name to quote in errors
 * @returns {{ entries: { name: string, size: number, type: string }[], terminatorOffset: number }}
 */
export function inspectTarball(
  bytes: Buffer | Uint8Array,
  label = 'tarball',
): { entries: Array<{ name: string; size: number; type: string }>; terminatorOffset: number } {
  const compressed = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
  let tar: Buffer;
  try {
    tar = gunzipSync(compressed);
  } catch (error: unknown) {
    throw new Error(
      `${label}: not valid gzip data (${error instanceof Error ? error.message : 'unknown gzip error'})`,
    );
  }
  if (tar.length === 0) throw new Error(`${label}: decompressed archive is empty`);
  if (tar.length % BLOCK !== 0) {
    throw new Error(
      `${label}: decompressed size ${tar.length} is not a whole number of ${BLOCK}-byte blocks`,
    );
  }

  const entries = [];
  let offset = 0;
  while (offset + BLOCK <= tar.length) {
    if (isZeroBlock(tar, offset)) {
      const trailer = tar.length - offset;
      if (trailer < MIN_TERMINATOR) {
        throw new Error(
          `${label}: truncated end-of-archive terminator (${trailer} zero bytes, need at least ${MIN_TERMINATOR}) at offset ${offset}`,
        );
      }
      for (let index = offset; index < tar.length; index += 1) {
        if (tar[index] !== 0) {
          throw new Error(
            `${label}: non-zero data after the end-of-archive terminator at offset ${index}`,
          );
        }
      }
      return { entries, terminatorOffset: offset };
    }

    const stored = parseOctal(tar, offset + 148, 8, label);
    const computed = unsignedChecksum(tar, offset);
    if (stored !== computed && stored !== signedChecksum(tar, offset)) {
      throw new Error(
        `${label}: header checksum mismatch at offset ${offset} (stored ${stored}, computed ${computed})`,
      );
    }

    const name = tar
      .subarray(offset, offset + 100)
      .toString('latin1')
      .replace(/\0[\s\S]*$/, '');
    const size = parseOctal(tar, offset + 124, 12, label);
    const type = String.fromCharCode(tar[offset + 156] || 0x30);
    const padded = Math.ceil(size / BLOCK) * BLOCK;
    if (offset + BLOCK + padded > tar.length) {
      throw new Error(
        `${label}: entry ${JSON.stringify(name)} runs past the end of the archive (${padded} data bytes declared)`,
      );
    }

    entries.push({ name, size, type });
    offset += BLOCK + padded;
  }

  throw new Error(`${label}: missing end-of-archive terminator after ${entries.length} entries`);
}
