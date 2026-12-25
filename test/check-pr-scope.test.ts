import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { allChecks, prChecks } from '../scripts/check-pr-scope.mts';
import { verifyAcceptedExtension } from '../scripts/verify-accepted-extension.mts';

function workflowStepRun(workflow: string, name: string): string {
  const lines = workflow.split('\n');
  const nameIndex = lines.findIndex((line) => line.trim() === `- name: ${name}`);
  assert.ok(nameIndex >= 0, name);
  const runIndex = lines.findIndex(
    (line, index) => index > nameIndex && /^\s+run: \|$/u.test(line),
  );
  const runLine = lines[runIndex];
  assert.ok(runLine, name);
  const runIndent = runLine.match(/^(\s*)/u)?.[1]?.length ?? 0;
  const body: string[] = [];
  let contentIndent: number | undefined;
  for (let index = runIndex + 1; index < lines.length; index++) {
    const line = lines[index]!;
    if (line.trim() === '') {
      body.push('');
      continue;
    }
    const indent = line.match(/^(\s*)/u)?.[1]?.length ?? 0;
    if (indent <= runIndent) break;
    contentIndent ??= indent;
    body.push(line.slice(Math.min(indent, contentIndent)));
  }
  while (body[body.length - 1] === '') body.pop();
  return body.join('\n');
}

function git(args: readonly string[], cwd: string): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

test('PR paths select only the relevant native checks', () => {
  const none = { extension: false, browserDev: false, installer: false, windowsUninstall: false };
  const extension = { ...none, extension: true };
  assert.deepEqual(prChecks(['README.md', 'apps/site/Site.tsx']), none);
  assert.deepEqual(prChecks(['packages/storage-sqlite/src/migrations/index.ts']), none);
  assert.deepEqual(
    prChecks(['test/profile-backup.test.ts', 'apps/cospace-companion/src/host.rs']),
    extension,
  );
  for (const path of [
    'scripts/check-pr-scope.mts',
    'scripts/check-scope.mts',
    '.github/workflows/ci.yml',
  ])
    assert.deepEqual(
      prChecks([path]),
      { extension: true, browserDev: true, installer: true, windowsUninstall: true },
      path,
    );
  for (const path of [
    'test/browser-extension-dev-watch.test.ts',
    'apps/browser-extension/manifest.json',
  ])
    assert.deepEqual(prChecks([path]), { ...extension, browserDev: true }, path);
  for (const path of [
    'scripts/dev-browser-extension.mts',
    'scripts/configure-workbuddy-browser-mcp.mts',
    'scripts/lib/browser-extension-dev-session.mts',
    'test/dev-skill.test.ts',
  ])
    assert.deepEqual(prChecks([path]), { ...none, browserDev: true }, path);
  for (const path of [
    'packages/host-api/src/index.ts',
    'packages/review-core/src/kernel.ts',
    'package-lock.json',
    'scripts/acceptance.mts',
    'scripts/lib/acceptance-page.mts',
    'scripts/lib/cdp-page.mts',
    'scripts/e2e-profile-backup.mts',
    'scripts/lib/companion-e2e-report.mts',
    'scripts/verify-accepted-extension.mts',
  ])
    assert.deepEqual(prChecks([path]), extension, path);
  for (const path of [
    'apps/cospace-companion/src/install.rs',
    'apps/cospace-companion/tests/windows_uninstall.rs',
  ])
    assert.deepEqual(prChecks([path]), { ...extension, windowsUninstall: true }, path);
  assert.deepEqual(prChecks(['test/windows-uninstall.test.ts']), {
    ...none,
    windowsUninstall: true,
  });
  assert.deepEqual(prChecks(['test/windows-release-install.test.ts']), {
    ...none,
    windowsUninstall: true,
  });
  for (const path of [
    'scripts/check-residue.mts',
    'scripts/check-ui-usage.mts',
    'knip.json',
    'test/check-residue.test.ts',
  ])
    assert.deepEqual(prChecks([path]), { ...none, windowsUninstall: true }, path);
  assert.deepEqual(prChecks(['install/install.ps1']), {
    ...extension,
    installer: true,
    windowsUninstall: true,
  });
  for (const path of [
    'install/install.sh',
    'packages/agent-contract/src/index.ts',
    'packages/skill-install/src/index.ts',
  ])
    assert.deepEqual(prChecks([path]), { ...extension, installer: true }, path);
  for (const path of [
    'test/install-concurrency.test.ts',
    'test/install-skill-update.test.ts',
    'test/release-install.test.ts',
    'scripts/build-site.mts',
    'scripts/fetch-companion-assets.mts',
    'scripts/verify-companion-assets.mts',
    'scripts/verify-site-install-command.mts',
    'test/site-stable-install.test.ts',
  ])
    assert.deepEqual(prChecks([path]), { ...none, installer: true }, path);
});

test('every trigger selects checks and the protected gate requires selected job results', () => {
  assert.deepEqual(allChecks(), {
    extension: true,
    browserDev: true,
    installer: true,
    windowsUninstall: true,
  });
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const job = (name: string) =>
    new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [\\w-]+:\\n)`, 'mu').exec(workflow)?.[1];
  const scope = job('scope');
  const verify = job('verify');
  assert.ok(scope);
  assert.ok(verify);
  assert.doesNotMatch(scope, /if: github\.event_name == 'pull_request'/u);
  assert.match(scope, /PUSH_BEFORE: \$\{\{ github\.event\.before \}\}/u);
  assert.match(scope, /git cat-file -e "\$PUSH_BEFORE\^\{commit\}"/u);
  assert.match(scope, /check-pr-scope\.mts --all/u);
  assert.match(
    verify,
    /done\n\s+for pair in "\$REQUIRED_BROWSER_DEV:\$BROWSER_DEV" \\\n\s+"\$REQUIRED_INSTALLER:\$INSTALLER_MACOS" "\$REQUIRED_INSTALLER_WINDOWS:\$INSTALLER_WINDOWS"; do\n\s+case "\$pair" in\n\s+true:success\|false:skipped\)/u,
  );
});

test(
  'non-PR triggers select from the pushed diff or fall back to every check',
  { skip: process.platform === 'win32' },
  (t) => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'cospace-scope-repo-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    mkdirSync(path.join(directory, 'scripts'), { recursive: true });
    writeFileSync(
      path.join(directory, 'scripts/check-pr-scope.mts'),
      readFileSync(new URL('../scripts/check-pr-scope.mts', import.meta.url)),
    );
    writeFileSync(path.join(directory, 'README.md'), 'base\n');
    git(['init', '-q'], directory);
    git(['config', 'user.email', 'test@example.com'], directory);
    git(['config', 'user.name', 'Test'], directory);
    git(['add', '.'], directory);
    git(['commit', '-q', '-m', 'base'], directory);
    const base = git(['rev-parse', 'HEAD'], directory);
    mkdirSync(path.join(directory, 'scripts'), { recursive: true });
    writeFileSync(path.join(directory, 'scripts/verify-accepted-extension.mts'), 'export {};\n');
    git(['add', '.'], directory);
    git(['commit', '-q', '-m', 'extension verifier'], directory);
    const verifier = git(['rev-parse', 'HEAD'], directory);
    mkdirSync(path.join(directory, 'docs'), { recursive: true });
    writeFileSync(path.join(directory, 'docs/acceptance.md'), 'docs\n');
    git(['add', '.'], directory);
    git(['commit', '-q', '-m', 'docs'], directory);
    const docs = git(['rev-parse', 'HEAD'], directory);

    const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const selectRun = workflowStepRun(workflow, 'Select high-risk checks for this candidate');
    const select = (env: Record<string, string>) => {
      const output = path.join(directory, `output-${Math.random().toString(16).slice(2)}`);
      const result = spawnSync('bash', ['-c', selectRun], {
        cwd: directory,
        encoding: 'utf8',
        env: {
          ...process.env,
          EVENT_NAME: 'push',
          PULL_REQUEST_BASE: '',
          PUSH_BEFORE: base,
          CANDIDATE_SHA: verifier,
          GITHUB_OUTPUT: output,
          ...env,
        },
      });
      assert.equal(result.status, 0, result.stdout + result.stderr);
      return Object.fromEntries(
        readFileSync(output, 'utf8')
          .trim()
          .split('\n')
          .map((line) => line.split('=')),
      );
    };
    assert.deepEqual(select({}), {
      extension: 'true',
      browserDev: 'false',
      installer: 'false',
      windowsUninstall: 'false',
    });
    assert.deepEqual(select({ CANDIDATE_SHA: docs, PUSH_BEFORE: verifier }), {
      extension: 'false',
      browserDev: 'false',
      installer: 'false',
      windowsUninstall: 'false',
    });
    const fallbacks: Record<string, string>[] = [
      { PUSH_BEFORE: '0'.repeat(40) },
      { EVENT_NAME: 'workflow_dispatch', PUSH_BEFORE: '' },
    ];
    for (const env of fallbacks)
      assert.deepEqual(select(env), {
        extension: 'true',
        browserDev: 'true',
        installer: 'true',
        windowsUninstall: 'true',
      });
  },
);

test(
  'the protected gate rejects a selected native check that was skipped',
  { skip: process.platform === 'win32' },
  (t) => {
    const directory = mkdtempSync(path.join(os.tmpdir(), 'cospace-gate-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const bytes = Buffer.from('accepted-extension-bytes');
    writeFileSync(path.join(directory, 'cospace-browser-extension.zip'), bytes);
    const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
    const gateRun = workflowStepRun(
      workflow,
      'Require workspace success and selected optional results',
    );
    const baseEnv = {
      STATIC_CHECKS: 'success',
      STATIC_TYPES: 'success',
      TESTS: 'success',
      OTHER_BROWSER: 'success',
      OTHER_POPUP: 'success',
      OTHER_TOOLING_A: 'success',
      OTHER_TOOLING_B: 'success',
      ARCHITECTURE_CORE: 'success',
      ARCHITECTURE_API: 'success',
      BUILDS: 'success',
      COMPANION_WINDOWS: 'success',
      COMPANION_TEST: 'success',
      COMPANION_PREVIEW_MACOS: 'success',
      COMPANION_PREVIEW_WINDOWS: 'success',
      SCOPE: 'success',
      EXTENSION: 'success',
      EXTENSION_VERIFIED: createHash('sha256').update(bytes).digest('hex'),
      EXTENSION_ARTIFACT_DIR: directory,
      REQUIRED_EXTENSION: 'false',
      BROWSER_DEV: 'skipped',
      REQUIRED_BROWSER_DEV: 'false',
      REQUIRED_INSTALLER: 'false',
      INSTALLER_MACOS: 'skipped',
      REQUIRED_INSTALLER_WINDOWS: 'true',
      INSTALLER_WINDOWS: 'success',
      GITHUB_EVENT_NAME: 'push',
    };
    const runGate = (overrides: Record<string, string> = {}) =>
      spawnSync('bash', ['-c', gateRun], {
        cwd: process.cwd(),
        encoding: 'utf8',
        env: { ...process.env, ...baseEnv, ...overrides },
      });
    const passed = runGate();
    assert.equal(passed.status, 0, passed.stdout + passed.stderr);
    const failed = runGate({ REQUIRED_INSTALLER: 'true', INSTALLER_MACOS: 'skipped' });
    assert.notEqual(failed.status, 0);
    assert.match(failed.stdout + failed.stderr, /Unexpected check result: true:skipped/u);
    const missingDigest = runGate({ EXTENSION_VERIFIED: '' });
    assert.notEqual(missingDigest.status, 0);

    const skippedPreview = runGate({ COMPANION_PREVIEW_MACOS: 'skipped' });
    assert.notEqual(skippedPreview.status, 0);
    assert.match(
      skippedPreview.stdout + skippedPreview.stderr,
      /Companion review-link checks failed: skipped/u,
    );
    const requiredSkippedPreview = runGate({
      GITHUB_EVENT_NAME: 'pull_request',
      REQUIRED_EXTENSION: 'true',
      COMPANION_PREVIEW_MACOS: 'skipped',
    });
    assert.notEqual(requiredSkippedPreview.status, 0);
    assert.match(
      requiredSkippedPreview.stdout + requiredSkippedPreview.stderr,
      /Unexpected Companion review-link check result: true:skipped/u,
    );
    const unselectedPreview = runGate({
      GITHUB_EVENT_NAME: 'pull_request',
      REQUIRED_EXTENSION: 'false',
      EXTENSION: 'skipped',
      EXTENSION_VERIFIED: '',
      COMPANION_PREVIEW_MACOS: 'skipped',
      COMPANION_PREVIEW_WINDOWS: 'skipped',
    });
    assert.equal(unselectedPreview.status, 0, unselectedPreview.stdout + unselectedPreview.stderr);
  },
);

test('the extension round trip is selected without duplicating workspace test scopes', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const job = (name: string) =>
    new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [\\w-]+:\\n)`, 'mu').exec(workflow)?.[1];
  const extension = job('extension-round-trip');
  const tests = job('tests');
  const architectureCore = job('architecture-core');
  const architectureApi = job('architecture-api');
  assert.ok(extension);
  assert.ok(tests);
  assert.ok(architectureCore);
  assert.ok(architectureApi);
  assert.match(workflow, /name: Verify workspace \(ubuntu-latest, Node 24\)/u);
  assert.doesNotMatch(
    workflow,
    /outputs\.(?:migration|sending)|check:scope -- (?:migration|sending)/u,
  );
  assert.doesNotMatch(workflow, /Generated files must match their sources/u);
  assert.match(
    extension,
    /needs: scope[\s\S]*github\.event_name != 'pull_request' \|\| needs\.scope\.outputs\.extension == 'true'/u,
  );
  assert.match(extension, /uses: \.\/\.github\/workflows\/e2e-companion\.yml/u);
  const e2e = readFileSync(
    new URL('../.github/workflows/e2e-companion.yml', import.meta.url),
    'utf8',
  );
  assert.match(e2e, /uses: \.\/\.github\/actions\/companion-round-trip/u);
  assert.match(e2e, /COSPACE_E2E_EXTENSION:.*\/extension-package/u);
  assert.match(e2e, /Build extension and Companion in parallel/u);
  assert.match(e2e, /node scripts\/e2e-profile-backup\.mts[\s\S]*actions\/upload-artifact/u);
  assert.match(e2e, /prebuilt: 'true'/u);
  assert.match(tests, /node scripts\/check-workspace\.mts --stage coverage/u);
  assert.match(architectureCore, /node scripts\/check-workspace\.mts --stage architecture-core/u);
  assert.match(architectureApi, /node scripts\/check-workspace\.mts --stage architecture-api/u);
});

test('the protected workspace gate requires the Windows cross-check result', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const verify = /^  verify:\n([\s\S]*?)(?=^  [\w-]+:\n)/mu.exec(workflow)?.[1];
  assert.ok(verify);
  assert.match(verify, /^\s+- companion-windows$/mu);
  assert.match(verify, /^\s+- companion-test$/mu);
  assert.match(verify, /COMPANION_WINDOWS: \$\{\{ needs\.companion-windows\.result \}\}/u);
  assert.match(verify, /COMPANION_TEST: \$\{\{ needs\.companion-test\.result \}\}/u);
  assert.match(verify, /^\s+- companion-preview-macos$/mu);
  assert.match(verify, /^\s+- companion-preview-windows$/mu);
  assert.match(
    verify,
    /COMPANION_PREVIEW_MACOS: \$\{\{ needs\.companion-preview-macos\.result \}\}/u,
  );
  assert.match(
    verify,
    /COMPANION_PREVIEW_WINDOWS: \$\{\{ needs\.companion-preview-windows\.result \}\}/u,
  );
  assert.match(verify, /for result in [^\n]*"\$COMPANION_WINDOWS"[^\n]*"\$COMPANION_TEST"/u);
});

test('native review-link checks use the small Host/port scope on macOS and Windows', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const job = (name: string) =>
    new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [\\w-]+:\\n)`, 'mu').exec(workflow)?.[1];
  const macos = job('companion-preview-macos');
  const windows = job('companion-preview-windows');
  assert.ok(macos);
  assert.ok(windows);
  for (const [preview, runner] of [
    [macos, 'macos-latest'],
    [windows, 'windows-latest'],
  ] as const) {
    assert.match(preview, /needs: scope[\s\S]*needs\.scope\.outputs\.extension == 'true'/u);
    assert.match(preview, new RegExp(`runs-on: ${runner}`, 'u'));
  }
  assert.match(macos, /steps: &companion-preview-steps/u);
  assert.match(windows, /steps: \*companion-preview-steps/u);
  assert.match(
    macos,
    /cargo test --locked --manifest-path apps\/cospace-companion\/Cargo\.toml --test host_bridge review_ -- --test-threads=1/u,
  );
  assert.match(
    macos,
    /cargo test --locked --manifest-path apps\/cospace-companion\/Cargo\.toml --lib preview::tests/u,
  );
});

test('the extension gate distinguishes skipped, verified, and malformed selection', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const job = (name: string) =>
    new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [\\w-]+:\\n)`, 'mu').exec(workflow)?.[1];
  const scope = job('scope');
  const extension = job('extension-round-trip');
  const verify = job('verify');
  assert.ok(scope);
  assert.ok(extension);
  assert.ok(verify);
  assert.match(scope, /did not report a valid \$key selection/u);
  assert.match(
    extension,
    /needs: scope[\s\S]*if: github\.event_name != 'pull_request' \|\| needs\.scope\.outputs\.extension == 'true'/u,
  );
  assert.match(extension, /uses: \.\/\.github\/workflows\/e2e-companion\.yml/u);
  assert.doesNotMatch(workflow, /Warm Companion build cache on main/u);
  assert.match(verify, /SCOPE: \$\{\{ needs\.scope\.result \}\}/u);
  assert.match(
    verify,
    /EXTENSION_VERIFIED: \$\{\{ needs\.extension-round-trip\.outputs\.archive \}\}/u,
  );
  assert.match(verify, /REQUIRED_EXTENSION: \$\{\{ needs\.scope\.outputs\.extension \}\}/u);
  assert.match(verify, /true:success\)/u);
  assert.match(verify, /false:skipped\)/u);
  assert.match(verify, /grep -Eq '\^\[a-f0-9\]\{64\}\$'/u);
  assert.match(verify, /Extension acceptance did not report a verified artifact/u);
  assert.match(verify, /actions\/download-artifact@/u);
  assert.match(verify, /verify-accepted-extension\.mts/u);
});

test('optional native jobs stay gated by scope and are checked by the protected gate', () => {
  const workflow = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const job = (name: string) =>
    new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [\\w-]+:\\n)`, 'mu').exec(workflow)?.[1];
  const browserDev = job('browser-dev');
  const installerMacos = job('installer-macos');
  const installerWindows = job('installer-windows');
  const verify = job('verify');
  assert.ok(browserDev);
  assert.ok(installerMacos);
  assert.ok(installerWindows);
  assert.ok(verify);
  assert.match(browserDev, /needs: scope[\s\S]*needs\.scope\.outputs\.browserDev == 'true'/u);
  assert.match(installerMacos, /needs: scope[\s\S]*needs\.scope\.outputs\.installer == 'true'/u);
  assert.match(installerWindows, /needs: scope[\s\S]*needs\.scope\.outputs\.installer == 'true'/u);
  assert.match(verify, /REQUIRED_BROWSER_DEV: \$\{\{ needs\.scope\.outputs\.browserDev \}\}/u);
  assert.match(verify, /REQUIRED_INSTALLER: \$\{\{ needs\.scope\.outputs\.installer \}\}/u);
  assert.match(verify, /"\$REQUIRED_INSTALLER:\$INSTALLER_MACOS"/u);
  assert.match(verify, /"\$REQUIRED_INSTALLER_WINDOWS:\$INSTALLER_WINDOWS"/u);
  const required =
    "needs.scope.outputs.installer == 'true' || needs.scope.outputs.windowsUninstall == 'true'";
  assert.ok(installerWindows.includes('if: ' + required));
  assert.ok(verify.includes('REQUIRED_INSTALLER_WINDOWS: ${{ ' + required + ' }}'));
  assert.match(installerWindows, /steps: \*installer-steps/u);
  assert.match(
    workflow,
    /name: Run residue scanner smoke on native Windows\n\s+if: runner\.os == 'Windows'\n\s+run: npm run check:residue/u,
  );
  assert.match(
    installerMacos,
    /check:case -- apps\/cospace-companion\/tests\/windows_uninstall.rs windows_uninstall_/u,
  );
  assert.match(
    installerMacos,
    /check:case -- test\/windows-uninstall.test.ts "PowerShell uninstall/u,
  );
  assert.match(
    installerMacos,
    /check:case -- test\/windows-release-install.test.ts "PowerShell installer accepts valid archives/u,
  );
  assert.match(
    installerMacos,
    /check:case -- apps\/cospace-companion\/tests\/windows_uninstall.rs windows_uninstall_rolls_back_after_registration_changes_before_commit/u,
  );
  assert.match(
    installerMacos,
    /check:case -- apps\/cospace-companion\/tests\/windows_uninstall.rs windows_uninstall_preserves_acl_denied_registrations_and_retries/u,
  );
});

test('extension acceptance covers push, pull request, manual prepare and reusable workflows', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const prepare = readFileSync(
    new URL('../.github/workflows/prepare-browser-extension.yml', import.meta.url),
    'utf8',
  );
  const e2e = readFileSync(
    new URL('../.github/workflows/e2e-companion.yml', import.meta.url),
    'utf8',
  );
  const publish = readFileSync(
    new URL('../.github/workflows/publish-browser-extension.yml', import.meta.url),
    'utf8',
  );
  const extension = /^  extension-round-trip:\n([\s\S]*?)(?=^  [\w-]+:\n)/mu.exec(ci)?.[1];
  assert.ok(extension);
  assert.match(
    ci,
    /\non:\n  push:\n    branches:\n      - main\n[\s\S]*?\n  pull_request:\n    branches:\n      - main[\s\S]*?\n  workflow_dispatch:/u,
  );
  assert.match(
    extension,
    /github\.event_name != 'pull_request' \|\| needs\.scope\.outputs\.extension == 'true'/u,
  );
  assert.match(extension, /uses: \.\/\.github\/workflows\/e2e-companion\.yml/u);
  assert.doesNotMatch(ci, /Warm Companion build cache on main/u);
  assert.match(e2e, /workflow_call:/u);
  assert.match(e2e, /workflow_dispatch:/u);
  assert.match(e2e, /accepted-extension/u);
  assert.doesNotMatch(e2e, /if: github\.event_name == 'workflow_dispatch'/u);
  assert.match(e2e, /Build extension and Companion in parallel/u);
  assert.match(e2e, /cargo-cache/u);
  assert.match(e2e, /node scripts\/e2e-profile-backup\.mts[\s\S]*actions\/upload-artifact/u);
  assert.match(e2e, /prebuilt: 'true'/u);
  assert.match(e2e, /permissions:\n  contents: read/u);
  assert.doesNotMatch(e2e, /CWS_|publish-chrome-web-store|contents: write/u);
  const verify = /^  verify:\n([\s\S]*?)(?=^  [\w-]+:\n)/mu.exec(ci)?.[1];
  assert.ok(verify);
  assert.match(verify, /actions\/download-artifact@[\s\S]*name: accepted-extension/u);
  assert.match(verify, /verify-accepted-extension\.mts "\$artifact" "\$EXTENSION_VERIFIED"/u);
  assert.doesNotMatch(ci, /CWS_|publish-chrome-web-store/u);
  assert.match(prepare, /workflow_dispatch:/u);
  assert.match(prepare, /uses: \.\/\.github\/workflows\/e2e-companion\.yml/u);
  assert.match(prepare, /ACCEPTED_SHA/u);
  assert.match(prepare, /sha256sum "\$archive"/u);
  assert.match(publish, /tags:\s*\n\s*\s*- 'extension-v\*'/u);
  assert.doesNotMatch(publish, /workflow_dispatch:/u);
  assert.doesNotMatch(publish, /^  pull_request:/mu);
  assert.doesNotMatch(publish, /environment: chrome-web-store/u);
  assert.doesNotMatch(publish, /CWS_|publish-chrome-web-store/u);
  assert.match(publish, /release-manifest\.mts verify/u);
  assert.match(publish, /verify-release-provenance\.mts/u);
  assert.match(publish, /-F draft=false/u);
  assert.equal(
    existsSync(new URL('../scripts/publish-chrome-web-store.mts', import.meta.url)),
    false,
  );
  assert.deepEqual(prChecks(['README.md', 'docs/acceptance.md']), {
    extension: false,
    browserDev: false,
    installer: false,
    windowsUninstall: false,
  });
});

test('accepted extension verification rejects missing, empty, different and malformed artifacts', (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), 'cospace-extension-artifact-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const archive = path.join(directory, 'cospace-browser-extension.zip');
  const bytes = Buffer.from('accepted-extension-bytes');
  writeFileSync(archive, bytes);
  const digest = createHash('sha256').update(bytes).digest('hex');
  assert.equal(verifyAcceptedExtension(archive, digest), digest);
  assert.throws(
    () => verifyAcceptedExtension(path.join(directory, 'missing.zip'), digest),
    /missing/,
  );
  const empty = path.join(directory, 'empty.zip');
  writeFileSync(empty, '');
  assert.throws(() => verifyAcceptedExtension(empty, digest), /empty/);
  assert.throws(
    () => verifyAcceptedExtension(archive, 'f'.repeat(64)),
    /does not match acceptance digest/,
  );
  assert.throws(() => verifyAcceptedExtension(archive, 'not-a-digest'), /malformed/);
});

test('packaged popup clipboard verification uses the installed browser before release acceptance', () => {
  const action = readFileSync(
    new URL('../.github/actions/companion-round-trip/action.yml', import.meta.url),
    'utf8',
  );
  const install = action.indexOf('COSPACE_E2E_CHROME=$chrome');
  const popup = action.indexOf(
    "npm run check:case -- test/browser-popup.test.ts 'packaged extension popup copies the complete install prompt with its real extension id'",
  );
  const gate = action.indexOf('check-scope.mts release extension');
  assert.ok(install >= 0 && install < popup && popup < gate);
  assert.match(action.slice(install, popup), /COSPACE_E2E_EXTENSION/u);
});

test('release site builds fetch the Companion candidate and rehearse the built installers natively', () => {
  const ci = readFileSync(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const builds = /^  builds:\n([\s\S]*?)(?=^  [\w-]+:\n)/mu.exec(ci)?.[1];
  assert.ok(builds);
  assert.match(builds, /fetch-companion-assets\.mts/u);
  assert.match(builds, /npm run build:site:release -- --registry-latest/u);
  assert.match(builds, /verify-site-install-command\.mts --built --wait-for-registry --rehearse/u);
  const installerSteps = /steps: &installer-steps\n([\s\S]*?)(?=^  [\w-]+:)/mu.exec(ci)?.[1];
  assert.ok(installerSteps);
  assert.match(installerSteps, /fetch-companion-assets\.mts/u);
  assert.match(installerSteps, /npm run build:site:release -- --offline/u);
  assert.match(installerSteps, /verify-site-install-command\.mts --built --rehearse/u);
});
