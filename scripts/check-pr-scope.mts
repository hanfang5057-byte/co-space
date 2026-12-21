import { execFileSync } from 'node:child_process';

interface CheckPaths {
  files?: readonly string[];
  prefixes: readonly string[];
}

// Changes to selection or execution must exercise all conditional jobs.
const checkInputs = [
  '.github/workflows/ci.yml',
  'scripts/check-pr-scope.mts',
  'scripts/check-scope.mts',
];
const extension: CheckPaths = {
  files: [
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    ...checkInputs,
    'scripts/acceptance.mts',
    'scripts/lib/acceptance-page.mts',
    'scripts/lib/cdp-page.mts',
    'scripts/lib/companion-e2e-report.mts',
    'scripts/lib/release-acceptance.mts',
    '.github/workflows/build-companion.yml',
    '.github/workflows/e2e-companion.yml',
    '.github/workflows/prepare-browser-extension.yml',
    '.github/workflows/publish-browser-extension.yml',
    '.github/workflows/publish-companion.yml',
    'apps/browser-extension/native-host-config.ts',
    'assets/cospace-icon.svg',
    'release/cospace-companion-version.json',
    'release/browser-extension-version.json',
    'scripts/e2e-companion.mts',
    'scripts/e2e-profile-backup.mts',
    'scripts/generate-agents.mts',
    'scripts/generate-locales.mjs',
    'scripts/generate-mcp-contract.mts',
    'scripts/generate-popup-tokens.mts',
    'scripts/lib/companion-bridge-protocol.mts',
    'scripts/verify-accepted-extension.mts',
    'scripts/verify-extension-package.mts',
  ],
  prefixes: [
    '.github/actions/cargo-cache/',
    '.github/actions/companion-round-trip/',
    'apps/browser-extension/',
    'apps/cospace-companion/',
    'install/',
    'packages/adapter-contract/',
    'packages/agent-contract/',
    'packages/agents/',
    'packages/brand/',
    'packages/diagnostics/',
    'packages/host-api/',
    'packages/id/',
    'packages/locales/',
    'packages/profile/',
    'packages/review-core/',
    'packages/review-ui/',
    'packages/skill-install/',
    'packages/storage-indexeddb/',
    'packages/transport-http/',
    'packages/transport-mcp/',
    'scripts/check-companion-',
    'test/browser-',
    'test/companion-update-',
    'test/extension-',
    'test/popup-',
    'test/space-review-',
  ],
};

const installer: CheckPaths = {
  files: [
    ...checkInputs,
    'test/release-install.test.ts',
    'scripts/build-site.mts',
    'scripts/build-companion-assets.mts',
    'scripts/fetch-companion-assets.mts',
    'scripts/site-install-policy.mts',
    'scripts/verify-companion-assets.mts',
    'scripts/verify-site-install-command.mts',
    'test/site-stable-install.test.ts',
  ],
  prefixes: [
    'install/',
    'test/install-',
    'test/site-',
    'packages/agent-contract/',
    'packages/skill-install/',
  ],
};

const browserDev: CheckPaths = {
  files: [
    ...checkInputs,
    'scripts/dev-browser-extension.mts',
    'scripts/configure-workbuddy-browser-mcp.mts',
    'test/dev-skill.test.ts',
    'apps/browser-extension/native-host-config.ts',
    'apps/browser-extension/manifest.json',
  ],
  prefixes: ['scripts/lib/browser-extension-dev-', 'test/browser-extension-dev-'],
};

function matches(files: readonly string[], paths: CheckPaths): boolean {
  return files.some(
    (file) =>
      paths.files?.includes(file) || paths.prefixes.some((prefix) => file.startsWith(prefix)),
  );
}

/** Select the checks a pull request needs in addition to the full workspace gate. */
export function prChecks(files: readonly string[]) {
  return {
    extension: matches(files, extension),
    browserDev: matches(files, browserDev),
    installer: matches(files, installer),
    windowsUninstall: files.some((file) =>
      [
        ...checkInputs,
        'apps/cospace-companion/src/install.rs',
        'apps/cospace-companion/tests/windows_uninstall.rs',
        'install/install.ps1',
        'scripts/check-residue.mts',
        'scripts/check-ui-usage.mts',
        'scripts/residue-baseline.json',
        'knip.json',
        'test/check-residue.test.ts',
        'test/windows-release-install.test.ts',
        'test/windows-uninstall.test.ts',
      ].includes(file),
    ),
  };
}

/** Select every conditional check when no trustworthy base revision is available. */
export function allChecks() {
  return { extension: true, browserDev: true, installer: true, windowsUninstall: true };
}

function printChecks(checks: Record<string, boolean>) {
  for (const [check, required] of Object.entries(checks)) {
    console.log(`${check}=${required}`);
  }
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--all') {
    printChecks(allChecks());
  } else {
    const [base, merge] = args;
    if (!base || !merge || ![base, merge].every((sha) => /^[a-f0-9]{40}$/u.test(sha))) {
      throw new Error('Usage: node scripts/check-pr-scope.mts <base SHA> <merge SHA> | --all');
    }
    const changed = execFileSync(
      'git',
      ['diff', '--name-only', '-z', '--no-renames', base, merge, '--'],
      {
        encoding: 'utf8',
      },
    )
      .split('\0')
      .filter(Boolean);
    printChecks(prChecks(changed));
  }
}
