import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  parseCompanionUpdateStart,
  parseCompanionUpdateStatus,
} from '../apps/browser-extension/companion-update.ts';

test('status requires a valid version and a bounded operation shape', () => {
  const valid = {
    currentVersion: '1.0.0',
    capabilities: ['status', 'check', 'start'],
    check: { state: 'available', currentVersion: '1.0.0', latestVersion: '1.1.0' },
    operation: {
      schemaVersion: 1,
      operationId: 'AbCdEf0123456789',
      version: '1.1.0',
      phase: 'waiting_for_agents',
      errorCode: null,
    },
  };
  const parsed = parseCompanionUpdateStatus(valid);
  assert.equal(parsed?.check.state, 'available');
  assert.equal(parsed?.operation?.phase, 'waiting_for_agents');
  // Unknown fields from an older or newer host are ignored, not trusted.
  assert.notEqual(parseCompanionUpdateStatus({ ...valid, managementProtocolVersion: 2 }), null);
  assert.equal(
    parseCompanionUpdateStatus({ ...valid, check: { ...valid.check, latestVersion: '../bad' } }),
    null,
  );
  assert.equal(
    parseCompanionUpdateStatus({
      ...valid,
      operation: { ...valid.operation, operationId: '../bad' },
    }),
    null,
  );
  assert.equal(
    parseCompanionUpdateStatus({ ...valid, operation: { ...valid.operation, phase: 'unknown' } }),
    null,
  );
  assert.equal(
    parseCompanionUpdateStart({ operationId: 'AbCdEf0123456789', state: 'downloading' })?.state,
    'downloading',
  );
  assert.equal(
    parseCompanionUpdateStart({ operationId: 'AbCdEf0123456789', state: 'arbitrary' }),
    null,
  );
});
