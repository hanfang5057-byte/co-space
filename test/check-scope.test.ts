import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { assess } from '../scripts/lib/release-acceptance.mts';
import { readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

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
    'host_relays_mcp_requests_to_the_browser_and_back',
    'rust_companion_matches_the_reference_wire_contract',
    'registering_another_browser_preserves_existing_origins',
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

test('release CLI fails closed for absent hosts, missing files, empty and skipped seams', (t) => {
  const cwd = mkdtempSync(path.join(tmpdir(), 'release-check-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    COSPACE_DSH_INSTALL: cwd,
    COSPACE_E2E_CHROME: path.join(cwd, 'absent'),
    GITHUB_STEP_SUMMARY: '',
    GITHUB_OUTPUT: '',
  };
  delete env.NODE_TEST_CONTEXT;
  delete env.COSPACE_CHECK_SUITE;
  const run = (product: string) =>
    spawnSync(process.execPath, [checker, 'release', product, 'artifact'], {
      cwd,
      env,
      encoding: 'utf8',
    });
  assert.notEqual(run('dsh').status, 0);
  writeFileSync(path.join(cwd, 'artifact'), 'candidate');
  for (const product of ['dsh', 'extension']) {
    const check = run(product);
    assert.equal(check.status, 1);
    assert.match(check.stdout, /missing_dsh|missing_chromium/);
  }
  mkdirSync(path.join(cwd, 'scripts'));
  mkdirSync(path.join(cwd, 'test'));
  writeFileSync(path.join(cwd, 'scripts/build-client.mts'), '');
  writeFileSync(
    path.join(cwd, 'package.json'),
    '{"type":"module","name":"@deepseek-ai/dsh-root","version":"1.0.0"}',
  );
  const file = path.join(cwd, 'test/dsh-seams.test.ts');
  const source = readFileSync('test/dsh-seams.test.ts', 'utf8');
  const tests = [...source.matchAll(/^test\('([^']+)'/gm)].map(
    (m) => 'test(' + JSON.stringify(m[1]) + ',()=>{});',
  );
  assert.equal(tests.length, 6);
  const header = "import test from 'node:test';\n";
  for (const sample of [
    '',
    tests.slice(1).join('\n'),
    tests.join('\n').replace('test(', 'test.skip('),
    tests.join('\n').replace('test(', 'test.todo('),
  ]) {
    writeFileSync(file, header + sample);
    assert.equal(run('dsh').status, 1);
  }
  writeFileSync(file, header + tests.join('\n'));
  const valid = run('dsh');
  assert.equal(valid.status, 0, valid.stdout + valid.stderr);
  assert.match(valid.stdout, /"completed":6/);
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
  assert.match(
    dsh,
    /release-manifest\.mts verify[\s\S]+verify-release-provenance\.mts[\s\S]+prepare-dsh\.yml[\s\S]+npm publish "\$NPM_TARBALL"/,
  );
  assert.doesNotMatch(dsh, /npm run pack:dsh|check-scope\.mts release/);
  assert.doesNotMatch(dsh, /release extension/);
  assert.match(
    workflow('prepare-browser-extension'),
    /needs: \[preflight, acceptance, verify\][\s\S]+accepted-extension[\s\S]+needs.acceptance.outputs.archive[\s\S]+sha256sum[\s\S]+attest-build-provenance/,
  );
  assert.match(
    workflow('e2e-companion'),
    /steps.acceptance.outputs.archive[\s\S]+accepted-extension/,
  );
  assert.match(
    workflow('build-companion'),
    /steps.native.outputs.artifact[\s\S]+cat accepted.sha256[\s\S]+build-companion-assets/,
  );
  assert.match(
    workflow('build-companion'),
    /if: matrix.target == 'x86_64-unknown-linux-gnu'\s+timeout-minutes: 20\s+run: node scripts\/check-scope.mts release companion[\s\S]+upload-artifact/,
  );
});
