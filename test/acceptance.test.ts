import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { PAGE_OPERATIONS } from '../scripts/lib/acceptance-page.mts';
import {
  buildScenarioReport,
  requiredAssertions,
  type E2EAssertion,
} from '../scripts/lib/companion-e2e-report.mts';

test(
  'acceptance separates runs, verifies ownership and recovers interrupted hosts',
  { skip: !['linux', 'darwin'].includes(process.platform) },
  (t) => {
    const root = mkdtempSync('/tmp/csa-test-');
    const host = path.join(root, 'host');
    const sha = 'a'.repeat(40);
    const run = randomUUID();
    const call = (action: string, suffix = 'a', expected = 0) => {
      const output = spawnSync(
        process.execPath,
        ['scripts/acceptance.mts', action, '181', sha, run + suffix],
        { env: { ...process.env, COSPACE_E2E_CHROME: host }, encoding: 'utf8', timeout: 25000 },
      );
      assert.equal(output.status, expected, output.stdout + output.stderr);
      return JSON.parse(output.stdout);
    };
    t.after(() => {
      call('cleanup');
      call('cleanup', 'b');
      rmSync(root, { recursive: true, force: true });
    });
    const catalog = call('catalog');
    assert.equal(catalog.status, 'passed');
    assert.deepEqual(
      catalog.hosts.map((host: { id: string }) => host.id),
      ['browser-extension', 'dsh'],
    );
    assert.ok(catalog.hosts[0].standard.includes('popup'));
    assert.deepEqual(catalog.hosts[0].exploratory, [...PAGE_OPERATIONS]);
    assert.equal(catalog.hosts[1].standard[0], 'dsh');
    assert.equal(call('doctor', 'a', 1).reason, 'missing_chromium');
    assert.equal(call('prepare', 'a', 1).status, 'blocked');
    writeFileSync(
      host,
      `#!/usr/bin/env node
const http=require('node:http'), fs=require('node:fs');
const dir=process.argv.find(a=>a.startsWith('--user-data-dir=')).split('=')[1];
const endpoint='/devtools/browser/test';
const server=http.createServer((req,res)=>res.end(JSON.stringify({webSocketDebuggerUrl:'ws://127.0.0.1:'+server.address().port+endpoint})));
server.listen(0,'127.0.0.1',()=>fs.writeFileSync(dir+'/DevToolsActivePort',server.address().port+'\\n'+endpoint));
`,
      { mode: 0o700 },
    );
    const a = call('prepare'),
      b = call('prepare', 'b');
    assert.notEqual(a.directory, b.directory);
    assert.notEqual(a.ipc, b.ipc);
    const owner = path.join(a.directory, 'owner');
    const original = readFileSync(owner);
    writeFileSync(owner, 'changed');
    assert.equal(call('cleanup', 'a', 1).reason, 'owner_mismatch');
    writeFileSync(owner, original);
    assert.equal(call('inspect', 'a', 1).status, 'failed');
    const first = call('start');
    const second = call('start', 'b');
    assert.notEqual(first.port, second.port);
    assert.equal(call('start', 'a', 1).reason, 'run_busy');
    assert.equal(call('stop').reason, 'stopped');
    assert.equal(call('inspect', 'a', 1).status, 'failed');
    const restarted = call('start');
    assert.equal(restarted.status, 'passed');
    assert.equal(typeof restarted.port, 'number');
    assert.equal(call('cleanup').reason, 'cleaned');
    assert.equal(call('cleanup').reason, 'already_clean');
    assert.equal(call('inspect', 'b').port, second.port);
    const lifecycle = call('report', 'b', 1);
    assert.equal(lifecycle.status, 'blocked');
    assert.equal(lifecycle.reason, 'scenario_missing');
    assert.equal(JSON.stringify(lifecycle).includes('http'), false);
    const scenarioPath = path.join(b.directory, 'scenario.json');
    writeFileSync(
      scenarioPath,
      JSON.stringify(
        buildScenarioReport('mcp', 'failed', 'assertion_failed', [
          { name: 'mcp.create_document', status: 'failed' },
        ]),
      ),
    );
    const scenario = call('report', 'b', 1);
    assert.equal(scenario.status, 'failed');
    assert.equal(scenario.reason, 'scenario_failed');
    assert.equal(scenario.scope, 'scenario');
    assert.equal(scenario.scenario, 'mcp');
    assert.deepEqual(scenario.assertions[0], {
      name: 'mcp.create_document',
      status: 'failed',
    });
    assert.ok(scenario.evidence.some((entry: { name: string }) => entry.name === 'scenario.json'));
    assert.ok(scenario.evidence.some((entry: { name: string }) => entry.name === 'assertion-1'));
    let passedReport: ReturnType<typeof buildScenarioReport> | undefined;
    for (const label of ['mcp', 'mcp+offline', 'all']) {
      const passedAssertions: E2EAssertion[] = (requiredAssertions(label) ?? []).map((name) => ({
        name,
        status: 'passed',
      }));
      passedReport = buildScenarioReport(label, 'passed', 'assertions_passed', passedAssertions);
      writeFileSync(scenarioPath, JSON.stringify(passedReport));
      const passed = call('report', 'b');
      assert.equal(passed.status, 'passed', label);
      assert.equal(passed.reason, 'scenario_passed', label);
      assert.equal(passed.scope, 'scenario', label);
      assert.equal(passed.scenario, label, label);
      assert.equal(passed.sha, sha, label);
      assert.equal(JSON.stringify(passed).includes(root), false, label);
      const lifecycleRaw = readFileSync(path.join(b.directory, 'lifecycle.json'), 'utf8');
      assert.equal(JSON.parse(lifecycleRaw).scenario, label, label);
      assert.equal(
        passed.evidence[0].sha256,
        createHash('sha256').update(lifecycleRaw).digest('hex'),
        label,
      );
      assert.match(passed.evidence[0].sha256, /^[0-9a-f]{64}$/);
    }
    assert.ok(passedReport);
    writeFileSync(
      scenarioPath,
      JSON.stringify({
        ...passedReport,
        evidence: passedReport.evidence.map((entry, index) =>
          index === 0 ? { ...entry, sha256: 'e'.repeat(64) } : entry,
        ),
      }),
    );
    const tampered = call('report', 'b', 1);
    assert.equal(tampered.status, 'blocked');
    assert.equal(tampered.reason, 'invalid_scenario');
    writeFileSync(scenarioPath, '{"secret":"https://private.example/document"}');
    const invalid = call('report', 'b', 1);
    assert.equal(invalid.reason, 'invalid_scenario');
    assert.equal(JSON.stringify(invalid).includes('private.example'), false);
    assert.equal(JSON.stringify(invalid).includes('secret'), false);
  },
);
