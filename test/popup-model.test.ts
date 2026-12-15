import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  activeAgentCount,
  agentRows,
  assistantPhase,
  documentMeta,
  promptKind,
  sessionDisplayName,
  setupView,
  sortSessions,
  summarizeAssistant,
} from '../apps/browser-extension/popup-model.ts';
import type { AssistantSession } from '../apps/browser-extension/popup-model.ts';

const session = (
  version: string,
  agent: string | null,
  instanceId = 'AbCdEf0123456789',
): AssistantSession => ({
  instanceId,
  agent,
  companionVersion: version,
  lastSeenAt: 0,
});

test('the popup home aggregates instead of naming a session', () => {
  assert.equal(summarizeAssistant([], '0.3.6').state, 'pending');
  assert.equal(summarizeAssistant([session('0.3.6', 'claude-code')], '0.3.6').state, 'online');
  const mixed = summarizeAssistant(
    [session('0.3.6', 'claude-code'), session('0.3.5', 'cursor', 'AbCdEf9876543210')],
    '0.3.6',
  );
  assert.equal(mixed.state, 'restart');
  assert.equal(mixed.pendingCount, 1);
  assert.equal(mixed.sessionCount, 2);
});

test('a restart outranks other states and an empty list is never online', () => {
  const stale = summarizeAssistant([session('0.3.4', null)], '0.3.6');
  assert.equal(stale.state, 'restart');
  const empty = summarizeAssistant([], '0.3.6');
  assert.equal(empty.state, 'pending');
  assert.equal(empty.pendingCount, 0);
});

test('sessions needing a restart sort first and by label', () => {
  const sorted = sortSessions(
    [
      session('0.3.6', 'cursor', 'b'),
      session('0.3.5', 'claude-code', 'c'),
      session('0.3.6', null, 'a'),
    ],
    '0.3.6',
  );
  assert.deepEqual(
    sorted.map((item) => item.instanceId),
    ['c', 'a', 'b'],
  );
});

test('document meta keeps the date and omits zero pending work', () => {
  const now = Date.parse('2026-01-03T12:00:00Z');
  assert.deepEqual(documentMeta('2026-01-03T01:00:00Z', 0, now), {
    date: 'today',
    isoDate: null,
    pending: 0,
  });
  assert.equal(documentMeta('2026-01-02T01:00:00Z', 2, now).date, 'yesterday');
  assert.equal(documentMeta('2025-12-20T01:00:00Z', 0, now).date, 'date');
  assert.equal(documentMeta(undefined, 0, now).date, 'unknown');
});

test('the setup prompt never asks for a download when the connector answers', () => {
  assert.equal(promptKind({ updateRequired: false, connectorOnline: false }), 'install');
  assert.equal(promptKind({ updateRequired: false, connectorOnline: true }), 'configure');
  // A pending upgrade outranks both, because the binary does have to be replaced.
  assert.equal(promptKind({ updateRequired: true, connectorOnline: true }), 'update');
  assert.equal(promptKind({ updateRequired: true, connectorOnline: false }), 'update');
});

test('a session shows its vocabulary name, its raw label, or the unknown copy', () => {
  const table: Record<string, string> = {
    'agent.claude': 'Claude',
    'agent.workbuddy': 'WorkBuddy',
  };
  const resolve = (key: string) => table[key] ?? null;
  assert.equal(sessionDisplayName('claude', resolve, '未知助手'), 'Claude');
  assert.equal(sessionDisplayName('workbuddy', resolve, '未知助手'), 'WorkBuddy');
  // An Agent outside the vocabulary stays readable instead of becoming "unknown".
  assert.equal(sessionDisplayName('cursor-nightly', resolve, '未知助手'), 'cursor-nightly');
  assert.equal(sessionDisplayName(null, resolve, '未知助手'), '未知助手');
});

test('a closed Agent reads as configured, not as never configured', () => {
  const now = 1_000_000_000;
  const session = {
    instanceId: 'a',
    agent: 'claude-code',
    companionVersion: '0.3.6',
    lastSeenAt: now,
  };
  assert.equal(assistantPhase({ sessions: [session], lastSession: null, now }), 'online');
  // The Agent was closed: no live session, but this machine has connected before.
  assert.equal(assistantPhase({ sessions: [], lastSession: { at: now - 1000 }, now }), 'idle');
  assert.equal(assistantPhase({ sessions: [], lastSession: null, now }), 'unconfigured');
  // A record older than the window stops claiming the machine is configured.
  const stale = now - 31 * 24 * 60 * 60 * 1000;
  assert.equal(assistantPhase({ sessions: [], lastSession: { at: stale }, now }), 'unconfigured');
});

test('the manage page only calls a genuinely fresh state first-run', () => {
  const fresh = {
    bridge: 'offline' as const,
    phase: 'unconfigured' as const,
    hostVersion: null,
    hasUpdateStatus: false,
    hasSessions: false,
    hasLastSession: false,
  };
  assert.equal(setupView(fresh), 'first-run');
  assert.equal(setupView({ ...fresh, bridge: 'checking' }), 'first-run');
  assert.equal(setupView({ ...fresh, bridge: 'online' }), 'normal');
  assert.equal(setupView({ ...fresh, bridge: 'attention' }), 'unknown');
  assert.equal(setupView({ ...fresh, hasLastSession: true }), 'unknown');
  assert.equal(setupView({ ...fresh, hasSessions: true }), 'unknown');
  assert.equal(setupView({ ...fresh, hostVersion: '0.3.7' }), 'unknown');
  assert.equal(setupView({ ...fresh, hasUpdateStatus: true }), 'unknown');
  assert.equal(setupView({ ...fresh, phase: 'idle' }), 'unknown');
});

test('the active count counts Agents, not windows', () => {
  const session = (id: string, agent: string | null) => ({
    instanceId: id,
    agent,
    companionVersion: '0.3.6',
    lastSeenAt: 0,
  });
  assert.equal(activeAgentCount([]), 0);
  assert.equal(activeAgentCount([session('a', 'claude-code'), session('b', 'claude-code')]), 1);
  assert.equal(activeAgentCount([session('a', 'claude-code'), session('b', 'codex')]), 2);
  // An unlabelled session still counts as one Agent.
  assert.equal(activeAgentCount([session('a', null)]), 1);
});

test('manage rows prefer live sessions, then configured, then the rest', () => {
  const agents = [
    { id: 'claude-code', installed: true, configured: true, labelled: true },
    { id: 'codex', installed: true, configured: true, labelled: false },
    { id: 'cursor', installed: true, configured: false, labelled: false },
  ];
  const rows = agentRows(agents, [
    { instanceId: 'a', agent: 'claude-code', companionVersion: '0.3.6', lastSeenAt: 0 },
  ]);
  assert.deepEqual(rows, [
    { id: 'claude-code', state: 'online', companionVersion: '0.3.6' },
    { id: 'codex', state: 'idle', companionVersion: null },
    { id: 'cursor', state: 'unconfigured', companionVersion: null },
  ]);
});
