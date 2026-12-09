import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { sanitizeEvent } from '../packages/diagnostics/src/index.ts';

test('diagnostics dialog remains available while the service is blocked', async () => {
  const dialog = await readFile(
    new URL('../packages/review-ui/src/SpaceDialog.tsx', import.meta.url),
    'utf8',
  );
  const app = await readFile(
    new URL('../packages/review-ui/src/SpaceApp.tsx', import.meta.url),
    'utf8',
  );
  assert.match(dialog, /open\s*&&\s*\(!blocked\s*\|\|\s*allowWhenBlocked\)/);
  assert.match(app, /<SpaceDialog\s+open=\{diagnosticSummary\s*!==\s*null\}\s+allowWhenBlocked/);
});

test('extension request failures enter the safe page diagnostics buffer', async () => {
  const entry = await readFile(
    new URL('../apps/browser-extension/review-entry.tsx', import.meta.url),
    'utf8',
  );
  const background = await readFile(
    new URL('../apps/browser-extension/background.ts', import.meta.url),
    'utf8',
  );
  assert.match(entry, /browserDiagnostic\('request\.failure'/);
  assert.match(entry, /operation: safeOperation\(method\)/);
  assert.match(entry, /errorCode,\s*faultDomain,\s*requestId,\s*phase/);
  assert.match(entry, /console\.error\('\[CoSpace diagnostics\] request\.failure'/);
  assert.match(background, /typeof error\.phase === 'string'/);
  assert.match(
    background,
    /function responseErrorCode\(error: unknown\)[\s\S]*safeErrorCode\(error\)[\s\S]*'EXTENSION_OPERATION_FAILED'/,
  );
  const event = sanitizeEvent({
    schemaVersion: 1,
    timestamp: '2026-12-06T00:00:00.000Z',
    level: 'error',
    event: 'request.failure',
    component: 'browser',
    host: 'browser-extension',
    runtimeId: 'ea2d143c-9c03-4513-8266-3690e7ab09d6',
    operation: 'decide',
    outcome: 'failure',
    errorCode: 'INTERNAL_ERROR',
    faultDomain: 'core',
    phase: 'decide-write',
  });
  assert.ok(event);
  assert.equal(event.phase, 'decide-write');
  assert.equal(event.host, 'browser-extension');
  assert.equal(event.faultDomain, 'core');
});
