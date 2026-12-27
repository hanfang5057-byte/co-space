import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveSendTarget,
  type SendTargetServices,
  type Session,
  type Workspace,
} from '../adapters/dsh/server/send-target.ts';

const session = (sessionId: string, updatedAt = 1, cwd?: string): Session => ({
  sessionId,
  updatedAt,
  ...(cwd === undefined ? {} : { cwd }),
});
const workspace = (id: string, overrides: Partial<Workspace> = {}): Workspace => ({
  id,
  title: id,
  defaultEnvironmentId: `env-${id}`,
  sessionIds: [],
  updatedAt: '2026-01-01T00:00:00.000Z',
  ...overrides,
});

type ServiceOverrides = Omit<
  Partial<SendTargetServices>,
  'sessionController' | 'workspaceController'
> & {
  sessionController?: Partial<NonNullable<SendTargetServices['sessionController']>>;
  workspaceController?: Partial<NonNullable<SendTargetServices['workspaceController']>>;
};
const services = (overrides: ServiceOverrides = {}): SendTargetServices => {
  const result: SendTargetServices = {
    sessionController: {
      list: async () => ({ items: [] }),
      create: async () => ({ sessionId: 'created-session' }),
      state: async () => ({ active: false }),
      ...overrides?.sessionController,
    },
    workspaceRegistry: { list: () => [], ...overrides?.workspaceRegistry },
    workspaceController: {
      initializeDefault: async () => undefined,
      create: async ({ path }) => ({ workspace: workspace('adopted', { path }) }),
      ...overrides?.workspaceController,
    },
    workingDirectory: { defaultDirectory: '/default', ...overrides?.workingDirectory },
  };
  return result;
};

test('an explicit session is validated and reused', async () => {
  const seen: unknown[] = [];
  const target = await resolveSendTarget(
    { sessionId: 's-1' },
    services({
      sessionController: {
        state: async (request) => {
          seen.push(request);
          return { active: true };
        },
      },
    }),
  );
  assert.deepEqual(target, { sessionId: 's-1', created: false });
  assert.deepEqual(seen, [{ sessionId: 's-1' }]);
});

test('an invalid explicit session is rejected before any comment is marked sending', async () => {
  await assert.rejects(
    resolveSendTarget(
      { sessionId: 'missing' },
      services({
        sessionController: {
          state: async () => {
            throw new Error('not found');
          },
        },
      }),
    ),
    (error: unknown) =>
      error !== null &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'SESSION_UNAVAILABLE',
  );
});

test('no current session reuses the most recently active workspace', async () => {
  const calls: Record<string, string | undefined>[] = [];
  const target = await resolveSendTarget(
    {},
    services({
      sessionController: {
        list: async () => ({ items: [session('old', 1), session('new', 20)] }),
        create: async (request) => {
          calls.push(request);
          return { sessionId: 'fresh' };
        },
      },
      workspaceRegistry: {
        list: () => [
          workspace('stale', { sessionIds: ['old'] }),
          workspace('active', { sessionIds: ['new'], title: 'Active repo' }),
        ],
      },
    }),
  );
  assert.equal(target.sessionId, 'fresh');
  assert.equal(target.created, true);
  assert.equal(target.workspace?.workspaceId, 'active');
  assert.deepEqual(calls, [{ workspaceId: 'active' }]);
});

test('a blank conversation already in the workspace is reused', async () => {
  const calls: Record<string, string | undefined>[] = [];
  const target = await resolveSendTarget(
    {},
    services({
      sessionController: {
        list: async () => ({
          items: [{ sessionId: 'blank', blank: true, cwd: '/workspace/active', updatedAt: 5 }],
        }),
        create: async (request) => {
          calls.push(request);
          return { sessionId: 'blank' };
        },
      },
      workspaceRegistry: {
        list: () => [workspace('active', { sessionIds: ['blank'] })],
        environments: { mainDirectory: () => '/workspace/active' },
      },
    }),
  );
  assert.equal(target.sessionId, 'blank');
  assert.equal(target.created, true);
  assert.deepEqual(calls, [{ workspaceId: 'active', sessionId: 'blank' }]);
});

test('the target reports the workspace main directory from the environment store', async () => {
  const target = await resolveSendTarget(
    {},
    services({
      workspaceRegistry: {
        list: () => [workspace('active', { defaultEnvironmentId: 'env-main' })],
        environments: {
          mainDirectory: (id) => (id === 'env-main' ? '/workspaces/main-folder' : '/other'),
        },
      },
    }),
  );
  assert.equal(target.workspace?.workspaceId, 'active');
  assert.equal(target.workspace?.path, '/workspaces/main-folder');
});

test('a legacy 0.3 workspace path remains the reported main directory without an environment store', async () => {
  const target = await resolveSendTarget(
    {},
    services({
      workspaceRegistry: {
        list: () => [workspace('legacy', { path: '/legacy/main-folder' })],
      },
    }),
  );
  assert.equal(target.workspace?.workspaceId, 'legacy');
  assert.equal(target.workspace?.path, '/legacy/main-folder');
});

test('blank reuse follows workspace membership after the main directory changes', async () => {
  const calls: Record<string, string | undefined>[] = [];
  const target = await resolveSendTarget(
    {},
    services({
      sessionController: {
        list: async () => ({
          items: [{ sessionId: 'blank', blank: true, cwd: '/workspace/old-main', updatedAt: 5 }],
        }),
        create: async (request) => {
          calls.push(request);
          return { sessionId: 'blank' };
        },
      },
      workspaceRegistry: {
        list: () => [workspace('active', { sessionIds: ['blank'] })],
        environments: { mainDirectory: () => '/workspace/new-main' },
      },
    }),
  );
  assert.equal(target.sessionId, 'blank');
  assert.equal(target.created, true);
  assert.deepEqual(calls, [{ workspaceId: 'active', sessionId: 'blank' }]);
});

test('no workspace creates the default workspace during first use', async () => {
  const target = await resolveSendTarget(
    {},
    services({
      workspaceController: {
        initializeDefault: async () => ({
          workspace: workspace('default', { title: 'Documents' }),
        }),
      },
    }),
  );
  assert.equal(target.sessionId, 'created-session');
  assert.equal(target.workspace?.workspaceId, 'default');
});

test('ungrouped sessions adopt their directory as a workspace', async () => {
  const created: Record<string, string | undefined>[] = [];
  const target = await resolveSendTarget(
    {},
    services({
      sessionController: {
        list: async () => ({ items: [session('s', 10, '/project')] }),
        create: async (request) => {
          created.push(request);
          return { sessionId: 'fresh' };
        },
      },
      workspaceController: {
        initializeDefault: async () => undefined,
        create: async ({ path }) => {
          created.push({ path });
          return { workspace: workspace('adopted', { path }) };
        },
      },
    }),
  );
  assert.equal(target.sessionId, 'fresh');
  assert.equal(target.workspace?.workspaceId, 'adopted');
  assert.deepEqual(created, [{ path: '/project' }, { workspaceId: 'adopted' }]);
});

test('no usable sessions or workspaces fails with a clear code', async () => {
  await assert.rejects(
    resolveSendTarget(
      {},
      {
        sessionController: {
          list: async () => ({ items: [] }),
          state: async () => null,
          create: async () => ({ sessionId: 'x' }),
        },
        workspaceRegistry: { list: () => [] },
        workspaceController: { initializeDefault: async () => undefined, create: async () => ({}) },
        workingDirectory: { defaultDirectory: '' },
      },
    ),
    (error: unknown) =>
      error !== null &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'SESSION_UNAVAILABLE' &&
      'message' in error &&
      typeof error.message === 'string' &&
      /工作区/.test(error.message),
  );
});

test('a new conversation uses the current workspace and never reuses the current blank session', async () => {
  const calls: Record<string, string | undefined>[] = [];
  const target = await resolveSendTarget(
    { excludeSessionId: 'current' },
    services({
      sessionController: {
        list: async () => ({
          items: [
            { ...session('current', 1, '/workspace/current'), blank: true },
            session('recent', 100),
          ],
        }),
        create: async (request) => {
          calls.push(request);
          return { sessionId: 'new' };
        },
      },
      workspaceRegistry: {
        list: () => [
          workspace('current', { sessionIds: ['current'] }),
          workspace('other', { sessionIds: ['recent'] }),
        ],
      },
    }),
  );
  assert.equal(target.sessionId, 'new');
  assert.deepEqual(calls, [{ workspaceId: 'current' }]);
});

test('new conversation resolution rejects the current session returned by the host', async () => {
  await assert.rejects(
    resolveSendTarget(
      { excludeSessionId: 'current' },
      services({
        sessionController: { create: async () => ({ sessionId: 'current' }) },
        workspaceRegistry: { list: () => [workspace('current', { sessionIds: ['current'] })] },
      }),
    ),
    (error: unknown) =>
      error !== null &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'SESSION_UNAVAILABLE',
  );
});

test('explicitly creating a conversation does not reuse another blank session', async () => {
  const calls: Record<string, string | undefined>[] = [];
  await resolveSendTarget(
    { forceNew: true },
    services({
      sessionController: {
        list: async () => ({
          items: [{ ...session('blank', 5, '/workspace/active'), blank: true }],
        }),
        create: async (request) => {
          calls.push(request);
          return { sessionId: 'new' };
        },
      },
      workspaceRegistry: { list: () => [workspace('active', { sessionIds: ['blank'] })] },
    }),
  );
  assert.deepEqual(calls, [{ workspaceId: 'active' }]);
});
