import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { clientConfig, observe, desktopLock } from '../scripts/lib/acceptance-client.mts';

for (const client of ['codex', 'workbuddy'] as const) {
  test(client + ' isolated config, desktop contention and cleanup', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'clients-'));
    try {
      const release = desktopLock(root);
      try {
        assert.throws(() => desktopLock(root));
        const file = clientConfig(client, root, '/bin/example', 'nonce');
        assert.match(readFileSync(file, 'utf8'), /acceptance-client.mts/);
        assert.throws(() => clientConfig(client, root, '/bin/example', 'nonce'));
      } finally {
        release();
      }
      desktopLock(root)();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
    assert.equal(existsSync(root), false);
  });
  test(client + ' requires matching client handshake and correlated successful calls', () => {
    const events: string[] = [];
    let wire = observe(client, 'synthetic', (event) => events.push(event));
    const request = (method: string, params: unknown, result: unknown) => {
      wire('in', { id: 1, method, params });
      wire('out', { id: 1, result });
    };
    const list = () =>
      request(
        'tools/list',
        {},
        { tools: [{ name: 'space_document_create' }, { name: 'space_document_read' }] },
      );
    request('initialize', { clientInfo: { name: 'mock' } }, { protocolVersion: 'v' });
    list();
    assert.equal(events.length, 0);
    request(
      'initialize',
      { clientInfo: { name: client, version: '1.0.0' } },
      { protocolVersion: 'v' },
    );
    list();
    const call = (name: string, args: unknown, text: string, isError = false) =>
      request(
        'tools/call',
        { name: 'space_document_' + name, arguments: args },
        { content: [{ type: 'text', text }], isError },
      );
    call('create', { text: 'synthetic' }, '{"id":"doc"}');
    call('read', { id: 'other' }, 'synthetic');
    call('read', { id: 'doc' }, 'synthetic', true);
    assert.deepEqual(events, ['configured', 'discovered', 'created']);
    call('read', { id: 'doc' }, '{"id":"other","content":"synthetic"}');
    assert.deepEqual(events, ['configured', 'discovered', 'created']);
    call('read', { id: 'doc' }, '{"id":"doc","content":"synthetic"}');
    assert.deepEqual(events, ['configured', 'discovered', 'created', 'read']);
    events.length = 0;
    wire = observe(client, 'synthetic', (event) => events.push(event), 'doc');
    request('initialize', { clientInfo: { name: client } }, { protocolVersion: 'v' });
    list();
    call('read', { id: 'other' }, '{"id":"other","content":"synthetic"}');
    assert.deepEqual(events, ['configured', 'discovered']);
    call('read', { id: 'doc' }, '{"id":"doc","content":"synthetic"}');
    assert.deepEqual(events, ['configured', 'discovered', 'recovered']);
  });
}

import { spawnSync } from 'node:child_process';
for (const client of ['codex', 'workbuddy']) {
  test(client + ' blocks before browser setup outside supervised mode', () => {
    const child = spawnSync(process.execPath, ['scripts/e2e-companion.mts', '--client', client], {
      env: { PATH: process.env.PATH },
      encoding: 'utf8',
    });
    assert.equal(child.status, 2);
    const report = JSON.parse(child.stdout);
    assert.equal(report.client, client);
    assert.equal(report.status, 'blocked');
    assert.match(report.reason, /^(isolation_required|client_missing|unsupported_platform)$/);
    assert.doesNotMatch(child.stdout, /[/\\]/);
  });
}
