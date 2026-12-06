import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { sanitizeEvent } from '../packages/diagnostics/src/index.js';

test('diagnostics dialog remains available while the service is blocked', async () => {
  const dialog = await readFile(new URL('../packages/review-ui/src/SpaceDialog.jsx', import.meta.url), 'utf8');
  const app = await readFile(new URL('../packages/review-ui/src/SpaceApp.jsx', import.meta.url), 'utf8');
  assert.match(dialog, /open&&\(!blocked\|\|allowWhenBlocked\)/);
  assert.match(app, /<SpaceDialog open=\{diagnosticSummary!==null\} allowWhenBlocked/);
});

test('extension request failures enter the safe page diagnostics buffer', async () => {
  const entry = await readFile(new URL('../apps/browser-extension/review-entry.jsx', import.meta.url), 'utf8');
  const background = await readFile(new URL('../apps/browser-extension/background.js', import.meta.url), 'utf8');
  assert.match(entry, /browserDiagnostic\('request\.failure'/);
  assert.match(entry, /operation: safeOperation\(method\)/);
  assert.match(entry, /errorCode, faultDomain, requestId, phase/);
  assert.match(entry, /console\.error\('\[CoSpace diagnostics\] request\.failure'/);
  assert.match(background, /phase: error\.phase \|\| 'message-handler'/);
  assert.match(background, /const code=safeErrorCode\(error\);return code==='INTERNAL_ERROR'\?'EXTENSION_OPERATION_FAILED':code/);
  const event = sanitizeEvent({ schemaVersion: 1, timestamp: '2026-12-06T00:00:00.000Z', level: 'error', event: 'request.failure', component: 'browser', host: 'browser-extension', runtimeId: 'ea2d143c-9c03-4513-8266-3690e7ab09d6', operation: 'decide', outcome: 'failure', errorCode: 'INTERNAL_ERROR', faultDomain: 'core', phase: 'decide-write' });
  assert.equal(event.phase, 'decide-write');
  assert.equal(event.host, 'browser-extension');
  assert.equal(event.faultDomain, 'core');
});
