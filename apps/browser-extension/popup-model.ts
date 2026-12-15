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

/** What the connector learned about one Agent, without any configuration value. */
export interface AgentReport {
  /** Label the Agent uses when it connects, e.g. `claude-code`. */
  id: string;
  /** The Agent's directory or configuration exists on this computer. */
  installed: boolean;
  /** Its MCP configuration carries a CoSpace entry. */
  configured: boolean;
  /** That entry passes `--agent`, so its sessions arrive labelled. */
  labelled: boolean;
}

/** One row of the manage page: a detected Agent and what it is doing now. */
export interface AgentRow {
  id: string;
  /** `online` has a live session; `idle` is configured but silent. */
  state: 'online' | 'idle' | 'unconfigured';
  /** Companion version of the live session, when there is one. */
  companionVersion: string | null;
}

/**
 * How long "this Agent connected before" still counts as configured.
 *
 * Long enough that a normal user never sees the setup prompt twice; short
 * enough that a machine whose configuration was removed eventually resets.
 */
const LAST_SESSION_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Decide whether this machine has an Agent connected, had one, or never had one.
 *
 * Detection alone is not enough: a client the connector cannot read, a remote
 * host or an in-process plugin all look "not configured" even when they are.
 * The remembered session is the fallback that keeps the setup prompt from
 * reappearing after the user closes their Agent.
 */
export function assistantPhase(input: {
  sessions: readonly AssistantSession[];
  lastSession: { at: number } | null;
  now: number;
}): 'online' | 'idle' | 'unconfigured' {
  if (input.sessions.length > 0) return 'online';
  const at = input.lastSession?.at;
  if (typeof at === 'number' && input.now - at <= LAST_SESSION_WINDOW_MS) return 'idle';
  return 'unconfigured';
}

/**
 * Choose the settings-page shape without mistaking a temporary disconnect for
 * a fresh install.
 *
 * A first-run page needs positive absence of both a live session and remembered
 * setup; any prior session, known connector version or update status makes the
 * disconnected state neutral instead. Attention states keep their dedicated
 * compatibility/update guidance.
 */
export function setupView(input: {
  bridge: 'checking' | 'online' | 'offline' | 'attention';
  phase: 'online' | 'idle' | 'unconfigured';
  hostVersion: string | null;
  hasUpdateStatus: boolean;
  hasSessions: boolean;
  hasLastSession: boolean;
}): 'first-run' | 'unknown' | 'normal' {
  if (input.bridge === 'online') return 'normal';
  if (input.bridge === 'attention') return 'unknown';
  if (
    input.phase === 'unconfigured' &&
    input.hostVersion === null &&
    !input.hasUpdateStatus &&
    !input.hasSessions &&
    !input.hasLastSession
  )
    return 'first-run';
  return 'unknown';
}

/** How many distinct Agents have a live session right now. */
export function activeAgentCount(sessions: readonly AssistantSession[]): number {
  const labels = new Set<string>();
  for (const session of sessions) labels.add(session.agent ?? 'agent');
  return labels.size;
}

/**
 * Merge the host's inventory with live sessions into manage-page rows.
 *
 * Sessions come first because they prove the Agent works; the inventory only
 * adds the Agents that are configured but silent, and the ones that are absent.
 */
export function agentRows(
  agents: readonly AgentReport[],
  sessions: readonly AssistantSession[],
): AgentRow[] {
  const live = new Map<string, string>();
  for (const session of sessions) live.set(session.agent ?? 'agent', session.companionVersion);
  const rows: AgentRow[] = [];
  const seen = new Set<string>();
  for (const [id, companionVersion] of live) {
    rows.push({ id, state: 'online', companionVersion });
    seen.add(id);
  }
  for (const agent of agents) {
    if (seen.has(agent.id)) continue;
    if (agent.configured) rows.push({ id: agent.id, state: 'idle', companionVersion: null });
  }
  for (const agent of agents) {
    if (seen.has(agent.id) || agent.configured) continue;
    rows.push({ id: agent.id, state: 'unconfigured', companionVersion: null });
  }
  return rows;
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
