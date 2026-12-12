/**
 * Popup state model.
 *
 * Pure functions and shared types that the popup renders from. Nothing here
 * touches the network, Chrome APIs or the DOM, so the aggregation that decides
 * what the popup claims can be reasoned about (and tested) on its own.
 */

/** One connected Agent session, as reported by the local Companion. */
export interface AssistantSession {
  /** Random per-process id; two windows of the same Agent are two sessions. */
  instanceId: string;
  /** Self-declared Agent label, or `null` when the session did not report one. */
  agent: string | null;
  /** Companion version the session runs, e.g. `0.3.6`. */
  companionVersion: string;
  /** Milliseconds since the last heartbeat. */
  lastSeenAt: number;
}

/** What the popup says about the assistant, never about a specific session. */
export type AssistantState = 'online' | 'pending' | 'restart' | 'reconnecting';

/** Aggregate assistant state and how many sessions need the user. */
export interface AssistantSummary {
  state: AssistantState;
  /** Sessions that are alive but running a stale or mismatched version. */
  pendingCount: number;
  /** Total live sessions; only the settings list is allowed to show it. */
  sessionCount: number;
}

/**
 * Collapse every session into one state for the popup home.
 *
 * The popup deliberately never names an Agent (multiple sessions with mixed
 * states are hard to explain in one line); the settings list owns identity.
 * Precedence: any session needing a restart wins, then any session still
 * reconnecting, then all online, and finally no session at all.
 */
export function summarizeAssistant(
  sessions: readonly AssistantSession[],
  companionVersion: string,
): AssistantSummary {
  const sessionCount = sessions.length;
  const stale = sessions.filter((session) => session.companionVersion !== companionVersion);
  if (stale.length > 0) return { state: 'restart', pendingCount: stale.length, sessionCount };
  if (sessionCount === 0) return { state: 'pending', pendingCount: 0, sessionCount };
  return { state: 'online', pendingCount: 0, sessionCount };
}

/** Stable ranking used by the settings list: the ones needing action come first. */
export function sortSessions(
  sessions: readonly AssistantSession[],
  companionVersion: string,
): AssistantSession[] {
  const rank = (session: AssistantSession): number =>
    session.companionVersion === companionVersion ? 1 : 0;
  return [...sessions].sort(
    (left, right) =>
      rank(left) - rank(right) ||
      left.agent?.localeCompare(right.agent ?? '') ||
      left.instanceId.localeCompare(right.instanceId),
  );
}

/** Localized-free description of a document's second line. */
export interface DocumentMeta {
  /** Relative date key the UI resolves against the active locale. */
  date: 'today' | 'yesterday' | 'date' | 'unknown';
  /** ISO date used when `date` is `'date'`. */
  isoDate: string | null;
  /** Number of pending suggestions, or 0 to omit the whole segment. */
  pending: number;
}

/** Split a document summary into the two facts the row shows. */
export function documentMeta(
  updatedAt: string | undefined,
  pending: number,
  now = Date.now(),
): DocumentMeta {
  const parsed = updatedAt ? Date.parse(updatedAt) : Number.NaN;
  if (Number.isNaN(parsed)) return { date: 'unknown', isoDate: null, pending };
  const day = 24 * 60 * 60 * 1000;
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const startOfDocument = new Date(parsed);
  startOfDocument.setHours(0, 0, 0, 0);
  const days = Math.round((startOfToday.getTime() - startOfDocument.getTime()) / day);
  if (days <= 0) return { date: 'today', isoDate: null, pending };
  if (days === 1) return { date: 'yesterday', isoDate: null, pending };
  const isoDate = `${startOfDocument.getFullYear()}-${String(startOfDocument.getMonth() + 1).padStart(2, '0')}-${String(startOfDocument.getDate()).padStart(2, '0')}`;
  return { date: 'date', isoDate, pending };
}

/** What the setup prompt should ask for: a download, an MCP entry, or an upgrade. */
export type PromptKind = 'install' | 'configure' | 'update';

/**
 * Pick the setup prompt from what is actually missing.
 *
 * A reachable connector means the binary is present, so the only missing piece
 * is the assistant's MCP entry — telling the agent to download again would be
 * wrong. A pending upgrade outranks both.
 */
export function promptKind(options: {
  updateRequired: boolean;
  connectorOnline: boolean;
}): PromptKind {
  if (options.updateRequired) return 'update';
  return options.connectorOnline ? 'configure' : 'install';
}

/**
 * What to print for one session: its localized Agent name, the raw label when
 * the vocabulary does not know it, or the caller's "unknown" copy.
 *
 * @param label - self-declared Agent label, or null when the session sent none.
 * @param resolve - looks up a localized name for a vocabulary key.
 * @param unknown - copy used when there is no label at all.
 */
export function sessionDisplayName(
  label: string | null,
  resolve: (key: string) => string | null,
  unknown: string,
): string {
  if (!label) return unknown;
  return resolve(`agent.${label}`) ?? label;
}
