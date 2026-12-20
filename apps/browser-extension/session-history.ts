/** Local storage key for the last Agent that reached this browser profile. */
export const LAST_SESSION_KEY = 'cospace.lastSession';

/** Only a successful lookup with no stored key establishes first-run eligibility. */
export type SessionHistory =
  { state: 'absent' } | { state: 'present'; at: number } | { state: 'unknown' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Read the remembered timestamp without exposing the Agent label to the popup. */
export async function readSessionHistory(): Promise<SessionHistory> {
  try {
    const stored: unknown = await chrome.storage.local.get(LAST_SESSION_KEY);
    if (!isRecord(stored)) return { state: 'unknown' };
    if (!Object.hasOwn(stored, LAST_SESSION_KEY)) return { state: 'absent' };
    const record = stored[LAST_SESSION_KEY];
    if (
      isRecord(record) &&
      typeof record.at === 'number' &&
      Number.isSafeInteger(record.at) &&
      record.at > 0
    )
      return { state: 'present', at: record.at };
  } catch {
    // A transient storage failure says nothing about earlier connections.
  }
  return { state: 'unknown' };
}
