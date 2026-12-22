/** Runtime lookup for the latest stable DSH plugin release. */

/** Registry endpoint the published site queries in the browser. */
export const DEFAULT_DSH_LATEST_URL = 'https://registry.npmjs.org/dsh-plugin-space/latest';

/** A stable three-part release version, without prerelease or dist-tag text. */
export const DSH_STABLE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/;

export type DshVersionFetcher = (url: string, init?: RequestInit) => Promise<Response>;

/** Read the version field from a registry latest payload, rejecting anything floating. */
export function parseLatestDshVersion(payload: unknown): string | null {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return null;
  const version = (payload as { version?: unknown }).version;
  return typeof version === 'string' && DSH_STABLE_VERSION.test(version) ? version : null;
}

/** Fetch the latest stable DSH version, returning null when the registry is unavailable. */
export async function fetchLatestDshVersion(
  fetcher: DshVersionFetcher,
  url: string,
): Promise<string | null> {
  if (url === '') return null;
  try {
    const response = await fetcher(url, {
      headers: { accept: 'application/json' },
      cache: 'no-store',
      signal: AbortSignal.timeout(4_000),
    });
    if (!response.ok) return null;
    return parseLatestDshVersion(await response.json());
  } catch {
    return null;
  }
}
