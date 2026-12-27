import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workspaceNameForSession } from '../adapters/dsh/client/workspace-name.ts';

test('workspace name comes from the workspace containing the exact session', () => {
  const items = [
    { title: 'Design', sessionIds: ['a'] },
    { title: 'Project', sessionIds: ['b', 'c'] },
  ];
  assert.equal(workspaceNameForSession(items, 'b'), 'Project');
  assert.equal(workspaceNameForSession(items, 'missing'), null);
  assert.equal(workspaceNameForSession(undefined, 'b'), null);
});

test('duplicate workspace titles are disambiguated by main directory', () => {
  const items = [
    { workspaceId: 'ws-1', title: 'Project', path: '/work/alpha', sessionIds: ['a'] },
    { workspaceId: 'ws-2', title: 'Project', path: '/work/beta', sessionIds: ['b'] },
  ];
  assert.equal(workspaceNameForSession(items, 'a'), 'Project · /work/alpha');
  assert.equal(workspaceNameForSession(items, 'b'), 'Project · /work/beta');
});

test('duplicate titles with the same directory fall back to the workspace id', () => {
  const items = [
    { workspaceId: 'ws-1', title: 'Project', path: '/work/shared', sessionIds: ['a'] },
    { workspaceId: 'ws-2', title: 'Project', path: '/work/shared', sessionIds: ['b'] },
  ];
  assert.equal(workspaceNameForSession(items, 'a'), 'Project · ws-1');
  assert.equal(workspaceNameForSession(items, 'b'), 'Project · ws-2');
});
