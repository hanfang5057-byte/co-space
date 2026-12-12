import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  documentMeta,
  promptKind,
  sessionDisplayName,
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
