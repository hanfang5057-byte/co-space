import { isRecord } from './records.ts';

/** A request identity computed once per transaction. */
export interface RequestFingerprint {
  /** The exact serialized request, kept so legacy rows can still be compared. */
  json: string;
  /** Digest of `json`; absent when WebCrypto is unavailable. */
  digest: {
    algorithm: 'sha256';
    length: number;
    value: string;
  } | null;
}

/** Describe a transaction request before the transaction opens. */
export async function describeRequest(payload: unknown): Promise<RequestFingerprint> {
  const json = JSON.stringify(payload) ?? 'null';
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return { json, digest: null };
  const bytes = new TextEncoder().encode(json);
  const hash = await subtle.digest('SHA-256', bytes);
  const value = [...new Uint8Array(hash)]
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
  return { json, digest: { algorithm: 'sha256', length: bytes.byteLength, value } };
}

/** SHA-256 of a text value as lowercase hex, or `null` without WebCrypto. */
export async function digestText(value: string): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) return null;
  const hash = await subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(hash)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** What to store on the operation row. */
export function storedFingerprint(fingerprint: RequestFingerprint): string | object {
  return fingerprint.digest ?? fingerprint.json;
}

/**
 * Compare a stored fingerprint with the request being replayed.
 *
 * Rows written before the digest existed hold the whole request string; they
 * still compare correctly and are left alone, so no migration is needed.
 */
export function matchesFingerprint(stored: unknown, fingerprint: RequestFingerprint): boolean {
  if (typeof stored === 'string') return stored === fingerprint.json;
  if (!isRecord(stored) || fingerprint.digest === null) return false;
  return (
    stored.algorithm === fingerprint.digest.algorithm &&
    stored.length === fingerprint.digest.length &&
    stored.value === fingerprint.digest.value
  );
}
