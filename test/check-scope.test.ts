import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { gzipSync } from 'node:zlib';
import { tarStream } from './support/tar-fixtures.ts';
import {
  assess,
  ciReleaseGate,
  validateDshClientBoundaryState,
  validateDshClientLoad,
  verifyCompanionEvidence,
  verifyDshEvidence,
  writeDshEvidence,
} from '../scripts/lib/release-acceptance.mts';
import { createReleaseManifest, sha256File } from '../scripts/release-manifest.mts';

const checker = path.resolve(import.meta.dirname, '../scripts/check-scope.mts');

test(
  'Companion scope stops on Clippy warnings while case runs stay focused',
  {
    skip: process.platform === 'win32',
  },
  (t) => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'cospace-cargo-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(
      path.join(cwd, 'cargo'),
      `#!/bin/sh
echo "$@"
case "$*" in
  "clippy "*"--all-targets -- -D warnings") exit 1 ;;
esac
`,
      { mode: 0o755 },
    );
    const execute = (...args: string[]) =>
      spawnSync(process.execPath, [checker, ...args], {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, PATH: cwd },
      });
    const scope = execute('scope', 'companion');
    assert.equal(scope.status, 1, scope.stdout);
    assert.match(scope.stdout, /^fmt .*--check.*\nclippy /u);
    assert.doesNotMatch(scope.stdout, /^test /mu);
    const single = execute('case', 'companion');
    assert.equal(single.status, 0, single.stderr);
    assert.match(single.stdout, /^test --locked /u);
  },
);

test(
  'Companion scope can run lint and test parts separately',
  {
    skip: process.platform === 'win32',
  },
  (t) => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'cospace-cargo-part-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    writeFileSync(
      path.join(cwd, 'cargo'),
      `#!/bin/sh
echo "$@"
exit 0
`,
      { mode: 0o755 },
    );
    const execute = (part: 'lint' | 'test') =>
      spawnSync(process.execPath, [checker, 'scope', 'companion'], {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, PATH: cwd, COSPACE_COMPANION_PART: part },
      });
    const lint = execute('lint');
    assert.equal(lint.status, 0, lint.stdout + lint.stderr);
    assert.match(lint.stdout, /^fmt .*--check/mu);
    assert.match(lint.stdout, /^clippy /mu);
    assert.doesNotMatch(lint.stdout, /^test /mu);
    const unit = execute('test');
    assert.equal(unit.status, 0, unit.stdout + unit.stderr);
    assert.match(unit.stdout, /^test --locked /mu);
    assert.doesNotMatch(unit.stdout, /^fmt |^clippy /mu);
  },
);

test('module failures print a command that selects the same nested case', (t) => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'cospace-check-scope-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  mkdirSync(path.join(workspace, 'test'));
  const file = 'test/transport-http-change-stream.test.mjs';
  writeFileSync(
    path.join(workspace, file),
    `import { describe, it } from 'node:test';
describe('recovery', () => it("doesn't lose [updates]", () => { throw new Error('missing revision'); }));
describe('another stream', () => it("doesn't lose [updates]", () => { console.log('other stream ran'); }));
it('needs chromium', { skip: 'Chromium executable missing' }, () => {});`,
  );
  const execute = (...args: string[]) => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    delete env.COSPACE_CHECK_SUITE;
    const result = spawnSync(process.execPath, [checker, ...args], {
      cwd: workspace,
      encoding: 'utf8',
      env,
    });
    assert.ifError(result.error);
    return { status: result.status, output: result.stdout + result.stderr };
  };

  const module = execute('scope', 'transport-http');
  assert.equal(module.status, 1, module.output);
  assert.match(module.output, /missing revision/);
  assert.match(module.output, /other stream ran/);
  assert.match(
    module.output,
    /Reproduce: npm run check:case -- .*test\/transport-http-change-stream\.test\.mjs/,
  );
  assert.match(module.output, /Reproduce:.*recovery .*lose \[updates\]/);

  const specific = execute('case', file, "recovery doesn't lose [updates]");
  assert.equal(specific.status, 1, specific.output);
  assert.match(specific.output, /missing revision/);
  assert.doesNotMatch(specific.output, /other stream ran/);

  const missing = execute('case', file, 'mispelled case');
  assert.notEqual(missing.status, 0, missing.output);
  assert.match(missing.output, /No runnable test matched/);

  const skipped = execute('case', file, 'needs chromium');
  assert.notEqual(skipped.status, 0, skipped.output);
  assert.match(skipped.output, /Chromium executable missing/);

  writeFileSync(
    path.join(workspace, 'test/space-review-send.test.mjs'),
    `import { test } from 'node:test'; test('sender', { skip: 'Chromium executable missing' }, () => {});`,
  );
  writeFileSync(
    path.join(workspace, 'test/host-send-concurrency.test.mjs'),
    `import { test } from 'node:test'; test('sender', () => {});`,
  );
  writeFileSync(path.join(workspace, 'test/browser-extension-dev-host.test.mjs'), 'test');
  const browserDev = execute('scope', 'browser-dev');
  assert.equal(browserDev.status, 1, browserDev.output);
  assert.match(
    browserDev.output,
    /Missing required test files.*browser-extension-dev-watch.*dev-skill/u,
  );
  const required = execute('scope', 'sending');
  assert.equal(required.status, 1, required.output);
  assert.match(required.output, /Required module has 1 skipped or TODO tests/);
});

test('release evidence requires a complete run of exactly the selected product', () => {
  const output = [
    'candidate_reports_version',
    'candidate_initializes_mcp',
    'candidate_doctor_matches',
    'candidate_native_install',
    'candidate_bridge_readback',
    'candidate_native_cleanup',
  ]
    .map((name) => 'test ' + name + ' ... ok')
    .join('\n');
  const hash = 'b'.repeat(64);
  assert.ok(assess('companion', output, 0, hash).passed);
  for (const sample of [
    '',
    output.split('\n').slice(1).join('\n'),
    output.replace('... ok', '... ignored'),
    output + '\n' + output,
  ]) {
    assert.ok(!assess('companion', sample, 0, hash).passed);
  }
  for (const code of [null, 1, 124, 130])
    assert.ok(!assess('companion', output, code, hash).passed);
  assert.ok(!assess('companion', output, 0, '').passed);
  assert.ok(!assess('extension', output, 0, hash).passed);
});

test('Companion release gate requires a complete successful CI run for the exact commit', () => {
  const commit = 'a'.repeat(40);
  const run = (overrides: Record<string, unknown> = {}) => ({
    databaseId: 10,
    headSha: commit,
    headBranch: 'main',
    status: 'completed',
    conclusion: 'success',
    url: 'https://github.com/example/actions/runs/10',
    ...overrides,
  });
  assert.deepEqual(ciReleaseGate([run()], { commit, branch: 'main' }), {
    ready: true,
    pending: false,
    reason: 'complete',
    run: { id: 10, url: 'https://github.com/example/actions/runs/10' },
  });
  assert.equal(ciReleaseGate([], { commit, branch: 'main' }).reason, 'ci_missing');
  assert.equal(
    ciReleaseGate([run({ headSha: 'b'.repeat(40) })], { commit, branch: 'main' }).reason,
    'ci_missing',
  );
  assert.equal(
    ciReleaseGate([run({ headBranch: 'feature' })], { commit, branch: 'main' }).reason,
    'ci_missing',
  );
  assert.equal(
    ciReleaseGate([run({ status: 'in_progress', conclusion: null })], { commit, branch: 'main' })
      .reason,
    'ci_pending',
  );
  assert.equal(
    ciReleaseGate([run({ status: 'completed', conclusion: 'cancelled' })], {
      commit,
      branch: 'main',
    }).reason,
    'ci_failed',
  );
  assert.equal(
    ciReleaseGate([run(), run({ databaseId: 11, conclusion: 'failure' })], {
      commit,
      branch: 'main',
    }).reason,
    'ci_failed',
  );
  assert.equal(
    ciReleaseGate([run(), run({ databaseId: 11, status: 'queued', conclusion: null })], {
      commit,
      branch: 'main',
    }).reason,
    'ci_pending',
  );
  assert.equal(
    ciReleaseGate([run(), run({ databaseId: 12 })], { commit, branch: 'main' }).run?.id,
    12,
  );
  assert.throws(() => ciReleaseGate([{ databaseId: 1 }], { commit }), /invalid_ci_evidence/);
  assert.throws(() => ciReleaseGate([run()], { commit: 'short' }), /invalid_ci_expected/);
});

test('Companion evidence requires candidate-bound native install and bridge checks', () => {
  const evidence = {
    schemaVersion: 1,
    product: 'companion',
    passed: true,
    platform: 'linux-x64',
    version: '1.2.3',
    artifactSha256: 'b'.repeat(64),
    checks: [
      'candidate_reports_version',
      'candidate_initializes_mcp',
      'candidate_doctor_matches',
      'candidate_native_install',
      'candidate_bridge_readback',
      'candidate_native_cleanup',
    ],
  };
  const expected = { platform: 'linux-x64', version: '1.2.3', artifactSha256: 'b'.repeat(64) };
  assert.equal(verifyCompanionEvidence(evidence, expected).platform, 'linux-x64');
  for (const mutate of [
    (value: Record<string, unknown>) => (value.artifactSha256 = 'c'.repeat(64)),
    (value: Record<string, unknown>) => (value.platform = 'windows-x64'),
    (value: Record<string, unknown>) => (value.version = '1.2.4'),
    (value: Record<string, unknown>) => (value.passed = false),
    (value: Record<string, unknown>) =>
      (value.checks = (value.checks as string[]).filter(
        (name) => name !== 'candidate_bridge_readback',
      )),
    (value: Record<string, unknown>) => delete value.checks,
  ]) {
    const copy = { ...evidence, checks: [...evidence.checks] };
    mutate(copy);
    assert.throws(() => verifyCompanionEvidence(copy, expected), /invalid_companion_evidence/);
  }
});

test(
  'Companion release acceptance executes the candidate binary for version, MCP and doctor',
  { skip: process.platform === 'win32' },
  (t) => {
    const cwd = mkdtempSync(path.join(tmpdir(), 'companion-candidate-'));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const output = path.join(cwd, 'github-output');
    writeFileSync(output, '');
    const version = JSON.parse(readFileSync('release/cospace-companion-version.json', 'utf8'))
      .version as string;
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      GITHUB_OUTPUT: output,
      GITHUB_STEP_SUMMARY: '',
    };
    delete env.NODE_TEST_CONTEXT;
    delete env.COSPACE_CHECK_SUITE;
    const run = (artifact: string) =>
      spawnSync(process.execPath, [checker, 'release', 'companion', artifact], {
        encoding: 'utf8',
        env,
      });
    const reportOf = (result: ReturnType<typeof run>) =>
      JSON.parse(result.stdout.trim().split('\n').at(-1) ?? '{}') as Record<string, unknown>;
    const script = (name: string, body: string) => {
      const file = path.join(cwd, name);
      writeFileSync(file, '#!/bin/sh\nset -eu\n' + body, { mode: 0o755 });
      return file;
    };
    const fakeCompanion = (name: string, options: { changed?: boolean } = {}) => {
      const file = path.join(cwd, name);
      const source = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const version = ${JSON.stringify(version)};
const changed = ${JSON.stringify(options.changed === true)};
const self = fs.realpathSync(process.argv[1]);
if (changed) fs.appendFileSync(self, '\\n// replaced during acceptance\\n');
const args = process.argv.slice(2);
const home = process.env.HOME;
const configHome = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
const manifest = process.platform === 'darwin'
  ? path.join(home, 'Library/Application Support/Google/Chrome/NativeMessagingHosts', 'com.cospace.review_bridge.json')
  : path.join(configHome, 'google-chrome', 'NativeMessagingHosts', 'com.cospace.review_bridge.json');
const profile = process.env.COSPACE_BROWSER_PROFILE || 'default';
const socket = path.join(home, '.cospace-browser-bridge', profile, 'bridge.sock');
function doctor(ready) {
  return { platform: process.platform, architecture: process.arch, version, bridgeEndpoint: socket, executable: self, ready, runtime: { state: 'host-offline', connected: false }, browsers: [] };
}
if (args[0] === 'version') { console.log(version); process.exit(0); }
if (args[0] === 'doctor') {
  const report = doctor(fs.existsSync(manifest));
  console.log(JSON.stringify(report));
  process.exit(report.ready ? 0 : 1);
}
if (args[0] === 'install-host') {
  const id = args[args.indexOf('--extension-id') + 1];
  fs.mkdirSync(path.dirname(manifest), { recursive: true });
  fs.writeFileSync(manifest, JSON.stringify({ name: 'com.cospace.review_bridge', description: 'fixture', path: self, type: 'stdio', allowed_origins: ['chrome-extension://' + id + '/'] }));
  process.exit(0);
}
if (args[0] === 'uninstall-host') {
  try { fs.unlinkSync(manifest); } catch {}
  process.exit(0);
}
if (args[0] === 'mcp') {
  let buffer = '';
  let pending = 0;
  const send = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    buffer += chunk;
    for (;;) {
      const end = buffer.indexOf('\\n');
      if (end < 0) break;
      const line = buffer.slice(0, end).trim();
      buffer = buffer.slice(end + 1);
      if (!line) continue;
      const message = JSON.parse(line);
      if (message.method === 'initialize') {
        send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: '2024-11-05', serverInfo: { name: 'CoSpace', version }, capabilities: {} } });
      } else if (message.method === 'tools/call' && message.params && message.params.name === 'space_document_read') {
        pending++;
        const client = net.connect(socket, () => {
          client.write(JSON.stringify({ id: 'AbCdEf01234567', method: 'readReviewDocument', args: { kernelBridgeVersion: 1, kernelArguments: ['doc-readback'] } }) + '\\n');
        });
        let reply = '';
        client.setEncoding('utf8');
        client.on('data', (chunk) => {
          reply += chunk;
          const end = reply.indexOf('\\n');
          if (end < 0) return;
          client.end();
          const parsed = JSON.parse(reply.slice(0, end));
          send({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: JSON.stringify(parsed.result) }], isError: false } });
          pending--;
        });
        client.on('error', () => { pending--; process.exit(1); });
      }
    }
  });
  process.stdin.on('end', () => { if (pending === 0) process.exit(0); });
  return;
}
if (args[0] && args[0].startsWith('chrome-extension://')) {
  const origin = args[0];
  const pendingClients = new Map();
  try { fs.mkdirSync(path.dirname(socket), { recursive: true }); } catch {}
  try { fs.unlinkSync(socket); } catch {}
  const server = net.createServer((connection) => {
    let data = '';
    connection.setEncoding('utf8');
    connection.on('data', (chunk) => {
      data += chunk;
      for (;;) {
        const end = data.indexOf('\\n');
        if (end < 0) break;
        const line = data.slice(0, end).trim();
        data = data.slice(end + 1);
        if (!line) continue;
        const request = JSON.parse(line);
        pendingClients.set(request.id, connection);
        const body = Buffer.from(JSON.stringify({ id: request.id, kind: 'mcp-request', method: request.method, args: request.args }));
        const header = Buffer.alloc(4);
        header.writeUInt32LE(body.length, 0);
        process.stdout.write(Buffer.concat([header, body]));
      }
    });
    connection.on('error', () => {});
  });
  server.listen(socket);
  const writeFrame = (message) => {
    const body = Buffer.from(JSON.stringify(message));
    const header = Buffer.alloc(4);
    header.writeUInt32LE(body.length, 0);
    process.stdout.write(Buffer.concat([header, body]));
  };
  let framing = Buffer.alloc(0);
  process.stdin.on('data', (chunk) => {
    framing = Buffer.concat([framing, chunk]);
    while (framing.length >= 4) {
      const length = framing.readUInt32LE(0);
      if (framing.length < 4 + length) break;
      const message = JSON.parse(framing.subarray(4, 4 + length).toString('utf8'));
      framing = framing.subarray(4 + length);
      if (message.method === 'ping') {
        writeFrame({ id: message.id, result: { companionVersion: version, protocolVersion: 1, negotiatedProtocolVersion: 1, minSupportedProtocolVersion: 1, maxSupportedProtocolVersion: 1, extensionOrigin: origin, exclusiveAccess: true, profile, buildKind: 'release' } });
      } else {
        const connection = pendingClients.get(message.id);
        if (connection) {
          pendingClients.delete(message.id);
          connection.write(JSON.stringify({ id: message.id, result: message.result }) + '\\n');
        }
      }
    }
  });
  process.stdin.on('end', () => process.exit(0));
  return;
}
process.exit(2);
`;
      writeFileSync(file, source, { mode: 0o755 });
      return file;
    };
    const mcpReply = JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      result: {
        protocolVersion: '2024-11-05',
        serverInfo: { name: 'CoSpace', version },
        capabilities: {},
      },
    });
    const doctorReply = (executable: string) =>
      JSON.stringify({
        platform: process.platform,
        architecture: process.arch,
        version,
        bridgeEndpoint: path.join(cwd, 'bridge.sock'),
        executable,
        ready: false,
        runtime: { state: 'host_offline', connected: false },
        browsers: [],
      });
    const valid = fakeCompanion('valid-companion');
    writeFileSync(output, '');
    const passed = run(valid);
    assert.equal(passed.status, 0, passed.stdout + passed.stderr);
    const passedReport = reportOf(passed);
    assert.equal(passedReport.product, 'companion');
    assert.equal(passedReport.passed, true);
    assert.equal(
      passedReport.platform,
      `${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`,
    );
    assert.deepEqual(passedReport.checks, [
      'candidate_reports_version',
      'candidate_initializes_mcp',
      'candidate_doctor_matches',
      'candidate_native_install',
      'candidate_bridge_readback',
      'candidate_native_cleanup',
    ]);
    const digest = createHash('sha256').update(readFileSync(valid)).digest('hex');
    assert.equal(passedReport.artifactSha256, digest);
    assert.match(readFileSync(output, 'utf8'), new RegExp(`^artifact=${digest}$`, 'm'));
    assert.equal(
      verifyCompanionEvidence(passedReport, {
        platform: String(passedReport.platform),
        artifactSha256: digest,
        version,
      }).artifactSha256,
      digest,
    );

    const bin = path.join(cwd, 'bin');
    const cargoMarker = path.join(cwd, 'cargo-called');
    mkdirSync(bin);
    writeFileSync(
      path.join(bin, 'cargo'),
      `#!/bin/sh\nprintf called > "${cargoMarker}"\nprintf 'test host_relays_mcp_requests_to_the_browser_and_back ... ok\\n'\nexit 0\n`,
      { mode: 0o755 },
    );
    env.PATH = bin + path.delimiter + (process.env.PATH ?? '');
    const plain = path.join(cwd, 'plain-text');
    writeFileSync(plain, 'not a binary\n');
    writeFileSync(output, '');
    const plainResult = run(plain);
    assert.equal(plainResult.status, 1, plainResult.stdout);
    assert.equal(reportOf(plainResult).passed, false);
    assert.match(plainResult.stdout, /"reason":"invalid_artifact"/);
    assert.equal(
      existsSync(cargoMarker),
      false,
      'candidate acceptance must not fall back to cargo',
    );
    assert.doesNotMatch(readFileSync(output, 'utf8'), /^artifact=/m);

    const cases: Array<[string, string, string]> = [
      ['wrong-version', `printf '%s\\n' '0.0.0'`, 'candidate_version_mismatch'],
      [
        'bad-mcp',
        `if [ "$1" = mcp ]; then printf '%s\\n' '{}'; else printf '%s\\n' '${version}'; fi`,
        'candidate_mcp_failed',
      ],
      [
        'bad-doctor',
        `if [ "$1" = mcp ]; then cat >/dev/null; printf '%s\\n' '${mcpReply}'; elif [ "$1" = doctor ]; then printf '%s\\n' '${doctorReply('/bin/sh')}'; else printf '%s\\n' '${version}'; fi`,
        'candidate_doctor_failed',
      ],
      [
        'missing-install',
        `if [ "$1" = mcp ]; then cat >/dev/null; printf '%s\\n' '${mcpReply}'; elif [ "$1" = doctor ]; then printf '%s\\n' '${doctorReply(path.join(cwd, 'missing-install'))}'; elif [ "$1" = version ]; then printf '%s\\n' '${version}'; else exit 2; fi`,
        'candidate_native_install',
      ],
    ];
    for (const [name, body, reason] of cases) {
      const artifact = script(name, body);
      writeFileSync(output, '');
      const result = run(artifact);
      assert.equal(result.status, 1, `${name}: ${result.stdout}`);
      assert.equal(reportOf(result).passed, false, name);
      assert.match(result.stdout, new RegExp(`"reason":"${reason}"`), name);
      assert.doesNotMatch(readFileSync(output, 'utf8'), /^artifact=/m, name);
    }
    const changed = fakeCompanion('changed-candidate', { changed: true });
    writeFileSync(output, '');
    const changedResult = run(changed);
    assert.equal(changedResult.status, 1, changedResult.stdout);
    assert.match(changedResult.stdout, /"reason":"artifact_changed"/);
    assert.doesNotMatch(readFileSync(output, 'utf8'), /^artifact=/m);
  },
);

test('full node scope requires critical migration and sending tests to complete', (t) => {
  const workspace = mkdtempSync(path.join(tmpdir(), 'cospace-check-scope-node-'));
  t.after(() => rmSync(workspace, { recursive: true, force: true }));
  mkdirSync(path.join(workspace, 'test'));
  const required = [
    'kernel-state-autoupgrade',
    'review-kernel-state-migration',
    'sqlite-schema-migration',
    'profile-backup',
    'host-send-concurrency',
    'space-review-send',
  ];
  const passing = `import { test } from 'node:test';\ntest('passes', () => {});\n`;
  const writeRequired = (name: string, source = passing) =>
    writeFileSync(path.join(workspace, `test/${name}.test.mjs`), source);
  for (const name of required) writeRequired(name);
  writeFileSync(
    path.join(workspace, 'test/env-dependent.test.mjs'),
    `import { test } from 'node:test';\ntest('needs a browser', { skip: 'browser missing' }, () => {});\n`,
  );
  const execute = () => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    delete env.COSPACE_CHECK_COVERAGE;
    delete env.COSPACE_CHECK_SUITE;
    const result = spawnSync(process.execPath, [checker, 'scope', 'node'], {
      cwd: workspace,
      encoding: 'utf8',
      env,
    });
    assert.ifError(result.error);
    return { status: result.status, output: result.stdout + result.stderr };
  };

  const valid = execute();
  assert.equal(valid.status, 0, valid.output);

  writeRequired(
    'space-review-send',
    `import { test } from 'node:test';\ntest('needs a browser', { skip: 'browser missing' }, () => {});\n`,
  );
  const skipped = execute();
  assert.equal(skipped.status, 1, skipped.output);
  assert.match(
    skipped.output,
    /Required test file test\/space-review-send\.test\.mjs has 1 skipped or TODO tests/u,
  );

  writeRequired('space-review-send');
  writeRequired(
    'host-send-concurrency',
    `import { test } from 'node:test';\ntest.todo('follow up later');\n`,
  );
  const todo = execute();
  assert.equal(todo.status, 1, todo.output);
  assert.match(
    todo.output,
    /Required test file test\/host-send-concurrency\.test\.mjs has 1 skipped or TODO tests/u,
  );

  writeRequired('host-send-concurrency');
  writeRequired('profile-backup', '// intentionally no runnable tests\n');
  const empty = execute();
  assert.equal(empty.status, 1, empty.output);
  assert.match(
    empty.output,
    /Required test file test\/profile-backup\.test\.mjs produced no runnable cases/u,
  );

  writeRequired('profile-backup');
  rmSync(path.join(workspace, 'test/profile-backup.test.mjs'));
  const missing = execute();
  assert.equal(missing.status, 1, missing.output);
  assert.match(missing.output, /Missing required test file: test\/profile-backup\.test\.\*/u);
});

test('release CLI rejects plain text, wrong packages and damaged entries without a credential', (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'release-check-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const output = path.join(cwd, 'github-output');
  writeFileSync(output, '');
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    COSPACE_DSH_INSTALL: cwd,
    COSPACE_E2E_CHROME: path.join(cwd, 'absent'),
    COSPACE_DSH_SHA: 'a'.repeat(40),
    GITHUB_STEP_SUMMARY: '',
    GITHUB_OUTPUT: output,
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.COSPACE_CHECK_SUITE;
  const run = (product: string, artifact = 'artifact') =>
    spawnSync(process.execPath, [checker, 'release', product, artifact], {
      cwd,
      env,
      encoding: 'utf8',
    });
  assert.notEqual(run('dsh').status, 0);
  writeFileSync(path.join(cwd, 'artifact'), 'candidate');
  const extension = run('extension');
  assert.equal(extension.status, 1);
  assert.match(extension.stdout, /missing_chromium/);
  writeFileSync(
    path.join(cwd, 'package.json'),
    '{"type":"module","name":"@deepseek-ai/dsh-root","version":"1.0.0"}',
  );
  const plain = path.join(cwd, 'not-binary.tgz');
  writeFileSync(plain, 'not a binary\n');
  const invalid = run('dsh', plain);
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stdout, /"reason":"invalid_artifact"/);
  assert.doesNotMatch(invalid.stdout, /"passed":true/);
  assert.doesNotMatch(readFileSync(output, 'utf8'), /^artifact=/m);

  const version = JSON.parse(readFileSync('release/npm-version.json', 'utf8')).version;
  const pack = (
    name: string,
    overrides: Record<string, string> = {},
    extraEntries: Record<string, string> = {},
  ): string => {
    const files: Record<string, string> = {
      'package.json': JSON.stringify({
        name: 'dsh-plugin-space',
        version,
        type: 'module',
        engines: { node: '^24.22.3 || >=26.13.1', dsh: '>=0.3.0-rc.1' },
        dependencies: {},
        dsh: { bundle: { patch: './cordis.patch.yml' }, client: { inject: [] } },
      }),
      'index.js': 'export const name = "dsh-space";\n',
      'client.js': 'window.__ModuleLoader__.load({id:"dsh-plugin-space",factory(){return {};}});\n',
      'cordis.patch.yml': '[]\n',
      'adapter.json': JSON.stringify({ id: 'dsh', version }),
      'README.md': `dsh plugin add dsh-plugin-space@${version}\n`,
      LICENSE: 'MIT\n',
      ...overrides,
    };
    // Build just the intended entries, independent of host tar defaults and filesystem metadata.
    const entries = Object.fromEntries(
      Object.entries(files).map(([file, content]) => [`package/${file}`, content]),
    );
    const target = path.join(cwd, name);
    writeFileSync(target, gzipSync(tarStream({ ...extraEntries, ...entries })));
    return target;
  };
  const extra = pack('extra-metadata.tgz', {}, { '._package': 'metadata' });
  const extraResult = run('dsh', extra);
  assert.notEqual(extraResult.status, 0);
  assert.match(extraResult.stdout, /"reason":"invalid_artifact"/);

  // The CLI still uses system tar to extract structurally valid archives.
  const probe = spawnSync('tar', ['--version'], { encoding: 'utf8' });
  if (probe.status === 0) {
    const wrong = pack('wrong-package.tgz', {
      'package.json': JSON.stringify({ name: 'not-dsh-plugin-space', version }),
    });
    const wrongResult = run('dsh', wrong);
    assert.notEqual(wrongResult.status, 0);
    assert.match(wrongResult.stdout, /"reason":"not_target_package"/);
    const damaged = pack('damaged-entry.tgz', { 'index.js': 'export const name = ;\n' });
    const damagedResult = run('dsh', damaged);
    assert.notEqual(damagedResult.status, 0);
    assert.match(damagedResult.stdout, /"reason":"invalid_package_entry"/);
    assert.doesNotMatch(readFileSync(output, 'utf8'), /^artifact=/m);
  }
});

test('isolated host probe runs the acceptance module directly and reports safe failures', () => {
  const result = spawnSync(
    process.execPath,
    [path.resolve(import.meta.dirname, '../scripts/lib/release-acceptance.mts')],
    {
      encoding: 'utf8',
      env: { ...process.env, COSPACE_ACCEPTANCE_OPTIONS: '{}' },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), {
    ok: false,
    reason: 'host_runtime_failed',
    checks: [],
  });
});

test('DSH release evidence requires all six seams and reports the digest only on success', () => {
  const source = readFileSync('test/dsh-seams.test.ts', 'utf8');
  const names = [...source.matchAll(/^test\('([^']+)'/gm)].map((match) => match[1]!);
  assert.equal(names.length, 6);
  const hash = 'c'.repeat(64);
  const tap = [
    ...names.map((name, index) => `ok ${index + 1} - ${name}`),
    '1..6',
    '# tests 6',
    '# pass 6',
    '# fail 0',
    '# cancelled 0',
    '# skipped 0',
    '# todo 0',
  ].join('\n');
  assert.ok(assess('dsh', tap, 0, hash).passed);
  for (const sample of [
    '',
    names
      .slice(1)
      .map((name, index) => `ok ${index + 1} - ${name}`)
      .join('\n'),
    tap.replace('ok 1 - ', 'not ok 1 - '),
    tap.replace('# skipped 0', '# skipped 1'),
    tap.replace('ok 1 - ', '# SKIP 1 - '),
    tap.replace('# pass 6', '# pass 5'),
  ]) {
    assert.ok(!assess('dsh', sample, 0, hash).passed, sample);
  }
  assert.ok(!assess('dsh', tap, 1, hash).passed);
});

test('DSH client preflight requires the boot row, declared injections, and exact served bytes', () => {
  const manifest = {
    name: 'dsh-plugin-space',
    version: '0.3.4',
    dsh: { client: { inject: ['@deepseek-ai/dsh-client-ui'] } },
  };
  const clientSource = `window.__ModuleLoader__.load({id:'dsh-plugin-space',factory(require){return {name:'dsh-space-client',inject:['slots','locale'],apply(){}};}});\n`;
  const graph = {
    entries: [
      {
        id: 'dsh-plugin-space',
        url: '/plugins/dsh-plugin-space.js',
        inject: ['@deepseek-ai/dsh-client-ui'],
      },
      { id: '@deepseek-ai/dsh-client-ui', url: '/plugins/ui.js', inject: [] },
    ],
  };
  assert.deepEqual(
    validateDshClientLoad({
      clientSource,
      manifest,
      graph,
      servedScript: clientSource,
    }),
    ['client_boot_graph', 'client_inject_available', 'client_bundle_served'],
  );
  assert.throws(
    () =>
      validateDshClientLoad({
        clientSource,
        manifest,
        graph: { entries: [] },
        servedScript: clientSource,
      }),
    /client_not_in_boot_graph/,
  );
  assert.throws(
    () =>
      validateDshClientLoad({
        clientSource,
        manifest,
        graph: {
          entries: [
            { id: 'dsh-plugin-space', url: '/plugins/dsh-plugin-space.js', inject: [] },
            graph.entries[1],
          ],
        },
        servedScript: clientSource,
      }),
    /client_inject_mismatch/,
  );
  assert.throws(
    () =>
      validateDshClientLoad({
        clientSource,
        manifest,
        graph: { entries: [graph.entries[0]] },
        servedScript: clientSource,
      }),
    /client_inject_missing/,
  );
  assert.throws(
    () =>
      validateDshClientLoad({
        clientSource,
        manifest,
        graph,
        servedScript: clientSource + '// changed',
      }),
    /client_bundle_mismatch/,
  );
});

test('DSH client service boundary rejects failed injected modules even when the server is healthy', () => {
  const state = {
    requiredInject: ['@deepseek-ai/dsh-client-locale', '@deepseek-ai/dsh-client-ui-renderer'],
    loadedModules: [
      'dsh-plugin-space',
      '@deepseek-ai/dsh-client-locale',
      '@deepseek-ai/dsh-client-ui-renderer',
    ],
    moduleErrors: [] as string[],
    requiredServices: ['slots', 'locale'],
    availableServices: ['slots', 'locale'],
    candidateActive: true,
    requiredSlots: ['main', 'sidebar.right.pane.tab'],
    candidateSlots: ['main', 'sidebar.right.pane.tab'],
    localeNamespace: 'space',
    localeKey: 'error.genericAction',
    localeValue: 'Something went wrong',
  };
  assert.deepEqual(validateDshClientBoundaryState(state), [
    'client_bundle_executed',
    'client_plugin_applied',
  ]);
  assert.throws(
    () =>
      validateDshClientBoundaryState({
        ...state,
        loadedModules: state.loadedModules.filter((id) => id !== '@deepseek-ai/dsh-client-locale'),
      }),
    /client_inject_load_failed/,
  );
  assert.throws(
    () =>
      validateDshClientBoundaryState({
        ...state,
        moduleErrors: ['@deepseek-ai/dsh-client-ui-renderer'],
      }),
    /client_inject_load_failed/,
  );
  assert.throws(
    () =>
      validateDshClientBoundaryState({
        ...state,
        availableServices: ['slots'],
      }),
    /client_plugin_not_active/,
  );
  assert.throws(
    () =>
      validateDshClientBoundaryState({
        ...state,
        candidateSlots: ['main'],
      }),
    /client_slots_unavailable/,
  );
  assert.throws(
    () =>
      validateDshClientBoundaryState({
        ...state,
        localeValue: state.localeKey,
      }),
    /client_locale_unavailable/,
  );
});

test('DSH evidence pins each host role to its trusted version, source, runtime, and candidate bytes', (t) => {
  const directory = mkdtempSync(path.join(tmpdir(), 'cospace-dsh-evidence-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const policy = JSON.parse(readFileSync('release/dsh-hosts.json', 'utf8')) as {
    minimum: {
      version: string;
      sourceSha: string;
      runtimeIntegrity: string;
    };
    current: { version: string; sourceSha: string; runtimeIntegrity: string };
  };
  const sameHostSpec =
    policy.minimum.version === policy.current.version &&
    policy.minimum.sourceSha === policy.current.sourceSha &&
    policy.minimum.runtimeIntegrity === policy.current.runtimeIntegrity;
  const artifact = path.join(directory, 'dsh-plugin-space-v0.3.4.tgz');
  writeFileSync(artifact, 'candidate bytes');
  const commit = 'a'.repeat(40);
  const manifest = createReleaseManifest({
    root: process.cwd(),
    product: 'dsh',
    version: '0.3.4',
    commit,
    runUrl: 'https://github.com/example/repo/actions/runs/1',
    files: [artifact],
    verification: ['checked'],
  });
  const manifestPath = path.join(directory, 'release-candidate.json');
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const digest = sha256File(artifact);
  const checks = [
    'plugin_create',
    'plugin_edit',
    'plugin_read',
    'plugin_restart',
    'client_boot_graph',
    'client_inject_available',
    'client_bundle_served',
    'client_bundle_executed',
    'client_plugin_applied',
  ];
  const baseReport = {
    product: 'dsh',
    passed: true,
    packageVersion: '0.3.4',
    commit,
    artifactSha256: digest,
    runtime: 'passed',
    runtimeChecks: checks,
    runtimeHostKind: 'npm-tarball',
  };
  const floorReportData = {
    ...baseReport,
    sourceHostVersion: policy.minimum.version,
    sourceHostSha: policy.minimum.sourceSha,
    runtimeHostVersion: policy.minimum.version,
    runtimeHostIntegrity: policy.minimum.runtimeIntegrity,
    runtimeHostTreeSha256: 'c'.repeat(64),
    runtimeHostTarballSha256: 'd'.repeat(64),
  };
  const currentReportData = {
    ...baseReport,
    sourceHostVersion: policy.current.version,
    sourceHostSha: policy.current.sourceSha,
    runtimeHostVersion: policy.current.version,
    runtimeHostIntegrity: policy.current.runtimeIntegrity,
    runtimeHostTreeSha256: 'e'.repeat(64),
    runtimeHostTarballSha256: 'f'.repeat(64),
  };
  const floorReport = path.join(directory, 'floor.json');
  const currentReport = path.join(directory, 'current.json');
  writeFileSync(floorReport, JSON.stringify(floorReportData));
  writeFileSync(currentReport, JSON.stringify(currentReportData));
  const output = path.join(directory, 'evidence.json');
  const env: NodeJS.ProcessEnv = {
    NPM_TARBALL: artifact,
    COSPACE_RELEASE_VERSION: '0.3.4',
    COSPACE_RELEASE_TAG: 'dsh-v0.3.4',
    COSPACE_RELEASE_COMMIT: commit,
    COSPACE_RELEASE_MANIFEST: manifestPath,
    COSPACE_DSH_FLOOR_REPORT: floorReport,
    COSPACE_DSH_CURRENT_REPORT: currentReport,
    COSPACE_DSH_EVIDENCE_OUTPUT: output,
  };
  const evidence = writeDshEvidence(env);
  assert.equal(evidence.hosts.length, 2);
  assert.equal(evidence.hosts[0]!.role, 'minimum');
  assert.equal(evidence.hosts[0]!.source.version, policy.minimum.version);
  assert.equal(evidence.hosts[0]!.source.sha, policy.minimum.sourceSha);
  assert.equal(evidence.hosts[0]!.runtime.integrity, policy.minimum.runtimeIntegrity);
  assert.equal(evidence.hosts[1]!.role, 'current');
  assert.equal(evidence.hosts[1]!.source.version, policy.current.version);
  assert.equal(evidence.hosts[1]!.source.sha, policy.current.sourceSha);
  assert.equal(evidence.hosts[1]!.runtime.integrity, policy.current.runtimeIntegrity);
  const writeReport = (name: string, value: unknown) => {
    const file = path.join(directory, name);
    writeFileSync(file, JSON.stringify(value));
    return file;
  };
  if (!sameHostSpec)
    assert.throws(
      () =>
        writeDshEvidence({
          ...env,
          COSPACE_DSH_FLOOR_REPORT: writeReport('same-runtime-as-floor.json', currentReportData),
        }),
      /evidence_mismatch/,
    );
  assert.throws(
    () =>
      writeDshEvidence({
        ...env,
        COSPACE_DSH_CURRENT_REPORT: writeReport('wrong-current-source.json', {
          ...currentReportData,
          sourceHostSha: '1'.repeat(40),
        }),
      }),
    /evidence_mismatch/,
  );
  assert.throws(
    () =>
      writeDshEvidence({
        ...env,
        COSPACE_DSH_CURRENT_REPORT: writeReport('wrong-current-version.json', {
          ...currentReportData,
          runtimeHostVersion:
            policy.current.version === policy.minimum.version
              ? '0.0.0-wrong'
              : policy.minimum.version,
        }),
      }),
    /evidence_mismatch/,
  );
  assert.throws(
    () =>
      writeDshEvidence({
        ...env,
        COSPACE_DSH_FLOOR_REPORT: writeReport('wrong-runtime-kind.json', {
          ...floorReportData,
          runtimeHostKind: 'source',
        }),
      }),
    /evidence_mismatch/,
  );
  assert.throws(
    () =>
      writeDshEvidence({
        ...env,
        COSPACE_DSH_FLOOR_REPORT: writeReport('wrong-integrity.json', {
          ...floorReportData,
          runtimeHostIntegrity:
            policy.current.runtimeIntegrity === policy.minimum.runtimeIntegrity
              ? 'sha512-wrong'
              : policy.current.runtimeIntegrity,
        }),
      }),
    /evidence_mismatch/,
  );
  for (const field of [
    'runtimeHostKind',
    'runtimeHostIntegrity',
    'runtimeHostTreeSha256',
    'runtimeHostTarballSha256',
  ] as const) {
    assert.throws(
      () =>
        writeDshEvidence({
          ...env,
          COSPACE_DSH_CURRENT_REPORT: writeReport(`missing-${field}.json`, {
            ...currentReportData,
            [field]: undefined,
          }),
        }),
      /evidence_mismatch/,
    );
  }
  const noClientCheck = writeReport('no-client-check.json', {
    ...currentReportData,
    runtimeChecks: checks.filter((name) => !name.startsWith('client_')),
  });
  assert.throws(
    () => writeDshEvidence({ ...env, COSPACE_DSH_CURRENT_REPORT: noClientCheck }),
    /evidence_mismatch/,
  );
  assert.throws(
    () => verifyDshEvidence({ ...env, COSPACE_DSH_EVIDENCE: output, COSPACE_RELEASE_TAG: '' }),
    /missing_evidence_input/,
  );
  const verified = verifyDshEvidence({ ...env, COSPACE_DSH_EVIDENCE: output });
  assert.equal(verified.candidate.sha256, digest);
  const rewriteEvidence = (mutate: (value: typeof evidence) => void) => {
    const copy = JSON.parse(JSON.stringify(evidence)) as typeof evidence;
    mutate(copy);
    writeFileSync(output, JSON.stringify(copy));
  };
  rewriteEvidence((value) => {
    value.candidate.sha256 = '9'.repeat(64);
  });
  assert.throws(
    () => verifyDshEvidence({ ...env, COSPACE_DSH_EVIDENCE: output }),
    /evidence_mismatch/,
  );
  rewriteEvidence((value) => {
    value.hosts = [value.hosts[0]!];
  });
  assert.throws(
    () => verifyDshEvidence({ ...env, COSPACE_DSH_EVIDENCE: output }),
    /evidence_mismatch/,
  );
  if (!sameHostSpec) {
    rewriteEvidence((value) => {
      value.hosts = [
        { ...value.hosts[1]!, role: 'minimum' },
        { ...value.hosts[0]!, role: 'current' },
      ];
    });
    assert.throws(
      () => verifyDshEvidence({ ...env, COSPACE_DSH_EVIDENCE: output }),
      /evidence_mismatch/,
    );
  }
  rewriteEvidence((value) => {
    const host = value.hosts[0]!;
    host.checks = host.checks.filter((name) => !name.startsWith('client_'));
  });
  assert.throws(
    () => verifyDshEvidence({ ...env, COSPACE_DSH_EVIDENCE: output }),
    /evidence_mismatch/,
  );
  rewriteEvidence((value) => {
    delete (value.hosts[0]!.runtime as unknown as Record<string, unknown>).tarballSha256;
  });
  assert.throws(
    () => verifyDshEvidence({ ...env, COSPACE_DSH_EVIDENCE: output }),
    /evidence_mismatch/,
  );
  writeFileSync(output, JSON.stringify(evidence));
  writeFileSync(artifact, 'different bytes');
  assert.throws(
    () => verifyDshEvidence({ ...env, COSPACE_DSH_EVIDENCE: output }),
    /artifact_not_in_candidate|evidence_mismatch/,
  );
});

test('product publishers bind required checks to their own artifacts', () => {
  const workflow = (name: string) => readFileSync('.github/workflows/' + name + '.yml', 'utf8');
  const dsh = workflow('publish-dsh');
  assert.match(
    workflow('prepare-dsh'),
    /run: npm run check\b[\s\S]+run: npm run check:dsh-version\b[\s\S]+run: npm run pack:dsh\b/,
  );
  assert.match(
    workflow('prepare-dsh'),
    /check-scope\.mts release dsh "\$NPM_TARBALL"[\s\S]+release-manifest\.mts create[\s\S]+release dsh[\s\S]+attest-build-provenance/,
  );
  const candidateJob = dsh.slice(dsh.indexOf('\n  candidate:'), dsh.indexOf('\n  verify:'));
  const verifyJob = dsh.slice(dsh.indexOf('\n  verify:'), dsh.indexOf('\n  publish:'));
  const publishJob = dsh.slice(dsh.indexOf('\n  publish:'));
  assert.match(
    candidateJob,
    /name: Fetch and verify the DSH candidate[\s\S]+permissions:\n\s+actions: read\n\s+attestations: read\n\s+contents: write\n\s+outputs:/,
  );
  assert.match(candidateJob, /gh release download "\$TAG"/);
  assert.match(verifyJob, /needs: candidate\n/);
  assert.match(verifyJob, /permissions:\n\s+actions: read\n\s+contents: read\n\s+steps:/);
  assert.doesNotMatch(verifyJob, /gh release download/);
  assert.doesNotMatch(verifyJob, /id-token:\s*write|contents:\s*write|npm publish/);
  assert.match(verifyJob, /check-scope\.mts release dsh "\$NPM_TARBALL"/);
  assert.match(verifyJob, /COSPACE_DSH_RUNTIME_REQUIRED: '1'/);
  assert.match(verifyJob, /COSPACE_DSH_RUNTIME_TARBALL[\s\S]+COSPACE_DSH_RUNTIME_INTEGRITY/);
  assert.match(
    verifyJob,
    /npm pack "@deepseek-ai\/dsh@\$floor_version"[\s\S]+npm pack "@deepseek-ai\/dsh@\$current_version"/,
  );
  assert.match(
    verifyJob,
    /loadDshHostPolicy\(\)[\s\S]+floor_ref=" \+ policy\.minimum\.ref[\s\S]+path: \.acceptance-dsh-floor/,
  );
  assert.match(
    verifyJob,
    /current_ref=" \+ policy\.current\.ref[\s\S]+path: \.acceptance-dsh-current/,
  );
  assert.match(verifyJob, /COSPACE_DSH_ROLE: minimum[\s\S]+COSPACE_DSH_ROLE: current/);
  assert.match(
    verifyJob,
    /floor_integrity" = "\$MINIMUM_INTEGRITY"[\s\S]+current_integrity" = "\$CURRENT_INTEGRITY"/,
  );
  assert.match(
    verifyJob,
    /writeDshEvidence\(\)[\s\S]+verifyDshEvidence\(\)[\s\S]+upload-artifact[\s\S]+dsh-host-evidence/,
  );
  assert.match(publishJob, /needs: verify/);
  assert.doesNotMatch(
    publishJob,
    /COSPACE_DSH_INSTALL|COSPACE_DSH_RUNTIME|check-scope\.mts release dsh|accept-floor|accept-current/,
  );
  assert.match(
    publishJob,
    /release-manifest\.mts verify[\s\S]+verify-release-provenance\.mts[\s\S]+download-artifact[\s\S]+verifyDshEvidence\(\)[\s\S]+sha256sum "\$NPM_TARBALL"[\s\S]+npm publish "\$NPM_TARBALL"/,
  );
  assert.match(publishJob, /DSH_ACCEPTED_ARTIFACT_SHA256[\s\S]+npm publish "\$NPM_TARBALL"/);
  assert.doesNotMatch(publishJob, /npm run pack:dsh|npm run build:dsh|release extension/);
  const rehearsal = workflow('dsh-host-rehearsal');
  assert.match(rehearsal, /permissions:\n\s+contents: read/);
  assert.match(rehearsal, /id: candidate[\s\S]+npm run pack:dsh/);
  assert.match(rehearsal, /check-scope\.mts release dsh "\$NPM_TARBALL"/);
  assert.match(rehearsal, /COSPACE_DSH_ROLE: minimum[\s\S]+COSPACE_DSH_ROLE: current/);
  assert.match(rehearsal, /writeDshEvidence\(\)[\s\S]+verifyDshEvidence\(\)/);
  assert.doesNotMatch(
    rehearsal,
    /id-token:\s*write|contents:\s*write|npm publish|gh release create/,
  );
  assert.match(
    workflow('prepare-browser-extension'),
    /needs: \[preflight, acceptance, verify\][\s\S]+accepted-extension[\s\S]+needs.acceptance.outputs.archive[\s\S]+sha256sum[\s\S]+attest-build-provenance/,
  );
  assert.match(
    workflow('e2e-companion'),
    /steps.acceptance.outputs.archive[\s\S]+accepted-extension/,
  );
  const buildCompanion = workflow('build-companion');
  assert.match(
    buildCompanion,
    /Wait for complete CI on this commit[\s\S]+ciReleaseGate[\s\S]+gh release create "\$TAG" --draft/,
  );
  assert.match(
    buildCompanion,
    /id: native[\s\S]+check-scope\.mts release companion[\s\S]+native-evidence\.json/,
  );
  assert.match(buildCompanion, /if: matrix\.platform != 'linux-arm64'[\s\S]+accepted\.sha256/);
  assert.match(
    buildCompanion,
    /accepted=0[\s\S]+linux-arm64 cross-built only; no native evidence claimed[\s\S]+verifyCompanionEvidence[\s\S]+chmod \+x "\$binary"[\s\S]+companion-round-trip[\s\S]+companion: \$\{\{ github\.workspace \}\}\/artifacts\/companion\/linux-x64\/cospace-companion[\s\S]+build-companion-assets[\s\S]+while IFS= read -r line; do args\+=\(--check "\$line"\); done[\s\S]+release-manifest\.mts create[\s\S]+gh release create "\$TAG" --draft/,
  );
  assert.match(
    workflow('publish-companion'),
    /Wait for complete CI on this commit[\s\S]+ciReleaseGate[\s\S]+gh release download "\$TAG"[\s\S]+-F draft=false/,
  );
  const roundTripAction = readFileSync('.github/actions/companion-round-trip/action.yml', 'utf8');
  assert.match(roundTripAction, /inputs:\s*\n\s+prebuilt:[\s\S]+companion:/);
  assert.match(
    roundTripAction,
    /COSPACE_E2E_COMPANION=\$candidate[\s\S]+COSPACE_E2E_COMPANION_SHA256=\$digest[\s\S]+sha256sum "\$COSPACE_E2E_COMPANION"/,
  );
});
