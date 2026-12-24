/** Fetch a user-pasted remote image without accepting local-network targets. */
import { MAX_IMAGE_ASSET_BYTES, sniffImageMime } from '@cospace/review-core';
import type { FetchImageAsset, RemoteImageAsset } from './review-api.ts';

const maxRedirects = 3;
const timeoutMs = 15_000;

function blockedIpv4(host: string): boolean {
  if (!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return false;
  const octets = host.split('.').map(Number);
  if (octets.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
  const [a = 0, b = 0] = octets;
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 0) ||
    (a === 192 && b === 168) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51) ||
    (a === 203 && b === 0) ||
    a >= 224
  );
}

/** Whether a hostname or IP literal can reach a local/private destination. */
export function isUnsafeImageHost(hostname: string): boolean {
  const host = hostname
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || !host.includes('.')) return true;
  if (
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.lan') ||
    host.endsWith('.home.arpa')
  )
    return true;
  if (blockedIpv4(host)) return true;
  if (host.includes(':')) {
    return (
      host === '::' ||
      host === '::1' ||
      host.startsWith('fc') ||
      host.startsWith('fd') ||
      host.startsWith('fe8') ||
      host.startsWith('fe9') ||
      host.startsWith('fea') ||
      host.startsWith('feb') ||
      host.startsWith('ff') ||
      host.startsWith('::ffff:') ||
      host.startsWith('64:ff9b:')
    );
  }
  return false;
}

function safeNameFromUrl(url: URL): string | undefined {
  const segment = url.pathname.split('/').filter(Boolean).at(-1);
  if (!segment) return undefined;
  try {
    const name = decodeURIComponent(segment).split(/[?#]/)[0];
    return name && name.length <= 240 ? name : undefined;
  } catch {
    return undefined;
  }
}

function codedError(
  code: string,
  faultDomain: 'edge' | 'external' | 'core',
  message: string,
): Error {
  return Object.assign(new Error(message), { code, faultDomain });
}

export interface RemoteImageFetchOptions {
  fetch?: typeof fetch;
  /** Optional DNS check a desktop host may supply for additional SSRF protection. */
  resolveHost?: (hostname: string) => Promise<string[]>;
}

/**
 * Read one explicitly pasted remote image.
 *
 * Only http(s) URLs are accepted. Private/local literal hosts are refused, each
 * redirect is re-checked, credentials are never forwarded, and the response is
 * bounded before its bytes are trusted as a supported image.
 */
export async function fetchRemoteImageAsset(
  value: string,
  options: RemoteImageFetchOptions = {},
): Promise<RemoteImageAsset> {
  let current: URL;
  try {
    current = new URL(value);
  } catch {
    throw codedError('INVALID_INPUT', 'edge', 'Image address is invalid');
  }
  const request = options.fetch ?? globalThis.fetch;
  if (typeof request !== 'function')
    throw codedError('IMAGE_FETCH_UNAVAILABLE', 'edge', 'Image fetching is unavailable');
  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    if (!['http:', 'https:'].includes(current.protocol) || current.username || current.password)
      throw codedError('INVALID_INPUT', 'edge', 'Image address is not allowed');
    if (isUnsafeImageHost(current.hostname))
      throw codedError('INVALID_INPUT', 'edge', 'Image address is not allowed');
    if (options.resolveHost) {
      let addresses: string[];
      try {
        addresses = await options.resolveHost(current.hostname.replace(/^\[|\]$/g, ''));
      } catch {
        throw codedError('IMAGE_FETCH_FAILED', 'external', 'Network image could not be reached');
      }
      if (addresses.length === 0 || addresses.some((address) => isUnsafeImageHost(address)))
        throw codedError('INVALID_INPUT', 'edge', 'Image address is not allowed');
    }
    let response: Response;
    try {
      response = await request(current, {
        method: 'GET',
        redirect: 'manual',
        credentials: 'omit',
        referrerPolicy: 'no-referrer',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: 'image/avif,image/webp,image/png,image/jpeg,image/gif,image/*;q=0.8' },
      });
    } catch {
      throw codedError('IMAGE_FETCH_FAILED', 'external', 'Network image could not be read');
    }
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location || redirects === maxRedirects)
        throw codedError('IMAGE_FETCH_FAILED', 'external', 'Image address redirected too often');
      try {
        current = new URL(location, current);
      } catch {
        throw codedError('IMAGE_FETCH_FAILED', 'external', 'Image address redirected invalidly');
      }
      continue;
    }
    if (!response.ok)
      throw codedError('IMAGE_FETCH_FAILED', 'external', 'Network image could not be read');
    const contentType = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (
      contentType &&
      !contentType.startsWith('image/') &&
      contentType !== 'application/octet-stream'
    )
      throw codedError('IMAGE_UNSUPPORTED', 'core', 'Network resource is not an image');
    const declared = Number(response.headers.get('content-length') ?? 'NaN');
    if (Number.isFinite(declared) && declared > MAX_IMAGE_ASSET_BYTES)
      throw codedError('IMAGE_TOO_LARGE', 'core', 'Image is too large');
    const reader = response.body?.getReader();
    if (!reader) throw codedError('IMAGE_FETCH_FAILED', 'external', 'Network image had no body');
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > MAX_IMAGE_ASSET_BYTES) {
          await reader.cancel().catch(() => {});
          throw codedError('IMAGE_TOO_LARGE', 'core', 'Image is too large');
        }
        chunks.push(value);
      }
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error) throw error;
      throw codedError('IMAGE_FETCH_FAILED', 'external', 'Network image could not be read');
    }
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    if (!sniffImageMime(bytes))
      throw codedError('IMAGE_UNSUPPORTED', 'core', 'Unsupported image format');
    return { bytes, ...(safeNameFromUrl(current) ? { name: safeNameFromUrl(current)! } : {}) };
  }
  throw codedError('IMAGE_FETCH_FAILED', 'external', 'Image address redirected too often');
}

export const fetchRemoteImageAssetForHost: FetchImageAsset = (url) => fetchRemoteImageAsset(url);
