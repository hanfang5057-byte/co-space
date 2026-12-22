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

import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

for (const [client, signal] of [
  ['codex', 'SIGINT'],
  ['workbuddy', 'SIGTERM'],
] as const) {
  test(
    client + ' interruption reaps client and detached browser before removing private state',
    { skip: process.platform === 'win32', timeout: 30000 },
    async (t) => {
      const root = mkdtempSync('/tmp/csa-client-');
      const file = (name: string) => path.join(root, name);
      const executable = (name: string, body: string) =>
        writeFileSync(file(name), '#!' + process.execPath + '\n' + body, { mode: 0o700 });
      mkdirSync(file('scripts/lib'), { recursive: true });
      copyFileSync('scripts/e2e-companion.mts', file('scripts/e2e-companion.mts'));
      for (const name of ['acceptance.mts', 'lib/cdp-page.mts', 'lib/companion-e2e-report.mts'])
        symlinkSync(path.resolve('scripts', name), file('scripts/' + name));
      // Replace only the OS-specific preflight in a disposable copy. Production has no bypass.
      const library = 'scripts/lib/acceptance-client.mts';
      const source = readFileSync(library, 'utf8');
      const boundary = source.indexOf('export function preflight(');
      assert.ok(boundary > 0);
      writeFileSync(
        file(library),
        source.slice(0, boundary) +
          `export function preflight(client){return {base:{client},executable:${JSON.stringify(file('client'))},blocked(){process.exit(2)}}}`,
      );
      writeFileSync(file('manifest.json'), '{}');
      executable(
        'companion',
        `
 const fs=require('node:fs');
 const dir=process.env.HOME+ (process.platform==='darwin'?'/Library/Application Support/Google/Chrome':'/.config/google-chrome')+'/NativeMessagingHosts';
 fs.mkdirSync(dir,{recursive:true});fs.writeFileSync(dir+'/com.cospace.review_bridge.json','{}');
 `,
      );
      executable(
        'browser',
        `
 const fs=require('node:fs'),http=require('node:http');
 const profile=process.argv.find(a=>a.startsWith('--user-data-dir=')).split('=')[1];
 const run=process.env.HOME+'/.cospace-browser-bridge/run';
 fs.mkdirSync(run,{recursive:true});fs.writeFileSync(run+'/bridge.sock','');
 fs.writeFileSync(${JSON.stringify(file('browser-state'))},JSON.stringify([process.pid,process.env.HOME]));
 const endpoint='/devtools/browser/test';
 const server=http.createServer((req,res)=>res.end(JSON.stringify({webSocketDebuggerUrl:'ws://127.0.0.1:'+server.address().port+endpoint})));
 server.listen(0,'127.0.0.1',()=>fs.writeFileSync(profile+'/DevToolsActivePort',server.address().port+'\\n'+endpoint));
 `,
      );
      executable(
        'client',
        `
 const fs=require('node:fs');
 process.on('SIGTERM',()=>{});
 fs.writeFileSync(${JSON.stringify(file('ready'))},String(process.pid));
 setInterval(()=>{if(!fs.existsSync(${JSON.stringify(file('ready'))})) process.exit(1);},100);
 `,
      );
      const child = spawn(
        process.execPath,
        [file('scripts/e2e-companion.mts'), '--client', client],
        {
          env: {
            PATH: process.env.PATH,
            COSPACE_E2E_EXTENSION: root,
            COSPACE_E2E_SHA: 'a'.repeat(40),
            COSPACE_E2E_CHROME: file('browser'),
            COSPACE_E2E_COMPANION: file('companion'),
          },
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      let output = '';
      child.stdout.on('data', (chunk) => {
        output += chunk;
      });
      const exited = once(child, 'close');
      t.after(() => {
        child.kill('SIGKILL');
        // The fixture exits on loss of this sentinel. Never signal a PID from disk.
        rmSync(file('ready'), { force: true });
        if (existsSync(file('browser-state'))) {
          const [, home] = JSON.parse(readFileSync(file('browser-state'), 'utf8'));
          const owner = path.join(home, '../owner');
          if (existsSync(owner)) {
            const { sha, run } = JSON.parse(readFileSync(owner, 'utf8'));
            spawnSync(process.execPath, ['scripts/acceptance.mts', 'cleanup', '0', sha, run]);
          }
        }
        rmSync(root, { recursive: true, force: true });
      });
      for (let i = 0; i < 150 && !existsSync(file('ready')) && child.exitCode === null; i++)
        await delay(100);
      assert.ok(existsSync(file('ready')), output);
      const [browserPid, home] = JSON.parse(readFileSync(file('browser-state'), 'utf8'));
      const directory = path.dirname(home);
      const clientPid = Number(readFileSync(file('ready'), 'utf8'));
      assert.ok(
        existsSync(
          path.join(directory, 'profile/NativeMessagingHosts/com.cospace.review_bridge.json'),
        ),
      );
      assert.throws(() => desktopLock(path.dirname(directory)));
      child.kill(signal);
      const [code] = await exited;
      assert.equal(code, signal === 'SIGINT' ? 130 : 143);
      assert.match(output, /"reason":"interrupted"/);
      assert.match(output, /"cleanup":true/);
      for (const pid of [clientPid, browserPid])
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      assert.equal(existsSync(directory), false);
      desktopLock(path.dirname(directory))();
    },
  );
}
