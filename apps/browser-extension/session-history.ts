/** Local storage key for the last Agent that reached this browser profile. */
export const LAST_SESSION_KEY = 'cospace.lastSession';

/** Only a successful lookup with no stored key establishes first-run eligibility. */
export type SessionHistory =
  { state: 'absent' } | { state: 'present'; at: number } | { state: 'unknown' };

/** Read the remembered timestamp without exposing the Agent label to the popup. */
export async function readSessionHistory(): Promise<SessionHistory> {
  try {
    const stored: unknown = await chrome.storage.local.get(LAST_SESSION_KEY);
    if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return { state: 'unknown' };
    if (!Object.hasOwn(stored, LAST_SESSION_KEY)) return { state: 'absent' };
    const record: unknown = Reflect.get(stored, LAST_SESSION_KEY);
    if (
      record &&
      typeof record === 'object' &&
      !Array.isArray(record) &&
      'at' in record &&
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
