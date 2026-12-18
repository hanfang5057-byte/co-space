import type { SessionHistory } from './session-history.ts';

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
  /** The unpacked development manifest uses a dedicated public key. */
  development: boolean;
  /** Only an explicit browser registration miss permits installation. */
  failure: string | undefined;
  bridge: 'checking' | 'online' | 'offline' | 'attention';
  phase: 'online' | 'idle' | 'unconfigured';
  hostVersion: string | null;
  hasUpdateStatus: boolean;
  hasSessions: boolean;
  history: SessionHistory['state'];
}): 'first-run' | 'unknown' | 'normal' {
  if (input.bridge === 'online') return 'normal';
  if (input.bridge === 'attention') return 'unknown';
  if (
    !input.development &&
    input.bridge === 'offline' &&
    input.failure === 'HOST_NOT_FOUND' &&
    input.phase === 'unconfigured' &&
    input.hostVersion === null &&
    !input.hasUpdateStatus &&
    !input.hasSessions &&
    input.history === 'absent'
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

/** One source for the manage-page rows and their summary counts. */
export interface AgentSummary {
  total: number;
  active: number;
  unconfigured: number;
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

/**
 * Summarize the same rows the manage page renders, so a live session and an
 * inventory entry can never disagree about an Agent's state in the header.
 */
export function agentSummary(rows: readonly AgentRow[]): AgentSummary {
  let active = 0;
  let unconfigured = 0;
  for (const row of rows) {
    if (row.state === 'online') active += 1;
    if (row.state === 'unconfigured') unconfigured += 1;
  }
  return { total: rows.length, active, unconfigured };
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
