import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  activeAgentCount,
  agentRows,
  agentSummary,
  assistantPhase,
  promptKind,
  setupView,
} from '../apps/browser-extension/popup-model.ts';

test('the setup prompt never asks for a download when the connector answers', () => {
  assert.equal(promptKind({ updateRequired: false, connectorOnline: false }), 'install');
  assert.equal(promptKind({ updateRequired: false, connectorOnline: true }), 'configure');
  // A pending upgrade outranks both, because the binary does have to be replaced.
  assert.equal(promptKind({ updateRequired: true, connectorOnline: true }), 'update');
  assert.equal(promptKind({ updateRequired: true, connectorOnline: false }), 'update');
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
  assert.deepEqual(agentSummary(rows), { total: 3, active: 1, unconfigured: 1 });
});

test('the summary counts the same rows when a live session conflicts with the inventory', () => {
  const agents = [
    { id: 'codex', installed: true, configured: false, labelled: false },
    { id: 'cursor', installed: true, configured: false, labelled: false },
  ];
  const rows = agentRows(agents, [
    { instanceId: 'a', agent: 'codex', companionVersion: '0.3.6', lastSeenAt: 0 },
  ]);
  assert.deepEqual(rows, [
    { id: 'codex', state: 'online', companionVersion: '0.3.6' },
    { id: 'cursor', state: 'unconfigured', companionVersion: null },
  ]);
  assert.deepEqual(agentSummary(rows), { total: 2, active: 1, unconfigured: 1 });
});
