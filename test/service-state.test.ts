import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createServiceState,
  isFatalServiceError,
} from '../packages/review-ui/src/service-state.ts';

test('initialization failure blocks until an explicit successful probe', async () => {
  let fail = true;
  const changes: Array<{ phase: 'loading' | 'ready' | 'checking' | 'failed'; error: unknown }> = [];
  const state = createServiceState(
    async () => {
      if (fail) throw Object.assign(new Error(), { code: 'INTERNAL_ERROR' });
      return {};
    },
    (call) => call('getTreeSnapshot'),
    (value) => changes.push(value),
  );
  assert.equal(await state.retry(), false);
  assert.equal(changes.at(-1)!.phase, 'failed');
  await assert.rejects(state.run('createDocument'), { code: 'SERVICE_STOPPING' });
  fail = false;
  assert.equal(await state.retry(), true);
  assert.equal(changes.at(-1)!.phase, 'ready');
});

test('fatal request failures block; ordinary conflicts do not', async () => {
  let code: string | null = 'CONFLICT';
  const changes: Array<{ phase: 'loading' | 'ready' | 'checking' | 'failed'; error: unknown }> = [];
  const state = createServiceState(
    async () => {
      if (code) throw Object.assign(new Error(), { code });
      return undefined;
    },
    (call) => call('probe'),
    (value) => changes.push(value),
  );
  code = null;
  await state.retry();
  code = 'CONFLICT';
  await assert.rejects(state.run('save'));
  assert.equal(changes.at(-1)!.phase, 'ready');
  code = 'SERVICE_ALREADY_RUNNING';
  await assert.rejects(state.run('save'));
  assert.equal(changes.at(-1)!.phase, 'failed');
  assert.equal(isFatalServiceError({ code: 'INTERNAL_ERROR' }), true);
  assert.equal(
    isFatalServiceError({ code: 'DATA_LAYOUT_MIGRATION_REQUIRED' }),
    true,
    'a profile that needs conversion must gate the surface instead of failing one operation',
  );
  assert.equal(
    isFatalServiceError({ code: 'EXTENSION_OPERATION_FAILED' }),
    false,
    'one browser operation failure must not disable the whole workspace',
  );
  assert.equal(isFatalServiceError(new Error('unexpected')), true);
  assert.equal(isFatalServiceError({ name: 'AbortError' }), false);
});

test('an earlier successful probe cannot hide a later fatal failure', async () => {
  let complete: ((value: unknown) => void) | undefined;
  const changes: Array<{ phase: 'loading' | 'ready' | 'checking' | 'failed'; error: unknown }> = [];
  const state = createServiceState(
    (method) =>
      method === 'probe'
        ? new Promise((resolve) => {
            complete = resolve;
          })
        : Promise.reject(Object.assign(new Error(), { code: 'UNAVAILABLE' })),
    (call) => call('probe'),
    (value) => changes.push(value),
  );
  const ready = state.retry();
  complete!({});
  await ready;
  const failed = state.run('write');
  const probing = state.retry();
  await assert.rejects(failed);
  complete!({});
  assert.equal(await probing, false);
  assert.equal(changes.at(-1)!.phase, 'failed');
});
