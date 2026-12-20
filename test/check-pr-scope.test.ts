import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { prChecks } from '../scripts/check-pr-scope.mts';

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
    'scripts/lib/companion-e2e-report.mts',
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
  ])
    assert.deepEqual(prChecks([path]), { ...none, installer: true }, path);
});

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
  assert.match(extension, /steps\.scope\.outputs\.extension == 'true'/u);
  assert.match(extension, /uses: \.\/\.github\/actions\/companion-round-trip/u);
  assert.match(extension, /COSPACE_E2E_EXTENSION:.*\/extension-package/u);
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
  assert.match(verify, /for result in [^\n]*"\$COMPANION_WINDOWS"[^\n]*"\$COMPANION_TEST"/u);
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
    /outputs:\s*\n\s+verified: \$\{\{ steps\.acceptance\.outputs\.archive \}\}/u,
  );
  assert.match(extension, /did not report a valid extension selection/u);
  assert.match(extension, /id: acceptance/u);
  assert.match(extension, /Confirm extension acceptance artifact/u);
  assert.match(
    extension,
    /if: github\.event_name != 'pull_request' \|\| steps\.scope\.outputs\.extension == 'true'/u,
  );
  assert.match(extension, /Warm Companion build cache on main/u);
  assert.match(verify, /SCOPE: \$\{\{ needs\.scope\.result \}\}/u);
  assert.match(
    verify,
    /EXTENSION_VERIFIED: \$\{\{ needs\.extension-round-trip\.outputs\.verified \}\}/u,
  );
  assert.match(verify, /REQUIRED_EXTENSION: \$\{\{ needs\.scope\.outputs\.extension \}\}/u);
  assert.match(verify, /true:success\)/u);
  assert.match(verify, /false:success\)/u);
  assert.match(verify, /grep -Eq '\^\[a-f0-9\]\{64\}\$'/u);
  assert.match(verify, /Extension acceptance did not report a verified artifact/u);
  assert.doesNotMatch(verify, /Extension acceptance ran outside a pull request/u);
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
    installerMacos,
    /check:case -- apps\/cospace-companion\/tests\/windows_uninstall.rs windows_uninstall_/u,
  );
  assert.match(
    installerMacos,
    /check:case -- test\/windows-uninstall.test.ts "PowerShell uninstall/u,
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
    /github\.event_name != 'pull_request' \|\| steps\.scope\.outputs\.extension == 'true'/u,
  );
  assert.doesNotMatch(extension, /if: steps\.scope\.outputs\.extension == 'true'/u);
  assert.match(e2e, /workflow_call:/u);
  assert.match(e2e, /workflow_dispatch:/u);
  assert.match(e2e, /accepted-extension/u);
  assert.doesNotMatch(e2e, /if: github\.event_name == 'workflow_dispatch'/u);
  assert.match(prepare, /workflow_dispatch:/u);
  assert.match(prepare, /uses: \.\/\.github\/workflows\/e2e-companion\.yml/u);
  assert.match(prepare, /ACCEPTED_SHA/u);
  assert.match(prepare, /sha256sum "\$archive"/u);
  assert.match(publish, /workflow_dispatch:/u);
  assert.match(publish, /inputs:\s*\n\s*tag:/u);
  assert.doesNotMatch(publish, /^  push:/mu);
  assert.doesNotMatch(publish, /^  pull_request:/mu);
  assert.match(publish, /environment: chrome-web-store/u);
  assert.deepEqual(prChecks(['README.md', 'docs/acceptance.md']), {
    extension: false,
    browserDev: false,
    installer: false,
    windowsUninstall: false,
  });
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
