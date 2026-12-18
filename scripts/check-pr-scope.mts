import { execFileSync } from 'node:child_process';

interface CheckPaths {
  files?: readonly string[];
  prefixes: readonly string[];
}

const everyCheck: CheckPaths = {
  files: [
    'package.json',
    'package-lock.json',
    'tsconfig.json',
    '.github/workflows/ci.yml',
    'scripts/check-pr-scope.mts',
    'scripts/check-scope.mts',
    'scripts/lib/release-acceptance.mts',
  ],
  prefixes: ['packages/review-core/'],
};

const migration: CheckPaths = {
  files: [
    'test/kernel-state-autoupgrade.test.ts',
    'test/review-kernel-state-migration.test.ts',
    'test/sqlite-schema-migration.test.ts',
    'test/profile-backup.test.ts',
    'test/migrate-data.test.ts',
  ],
  prefixes: [
    'packages/storage-sqlite/',
    'packages/storage-indexeddb/',
    'packages/profile/',
    'adapters/dsh/server/',
    'scripts/migrate-',
    'test/fixtures/',
  ],
};

const sending: CheckPaths = {
  files: ['test/space-review-send.test.ts'],
  prefixes: [
    'packages/host-api/',
    'packages/adapter-contract/',
    'packages/review-ui/',
    'adapters/dsh/',
    'test/host-send-',
  ],
};

const extension: CheckPaths = {
  files: [
    '.github/workflows/build-companion.yml',
    '.github/workflows/e2e-companion.yml',
    '.github/workflows/prepare-browser-extension.yml',
    '.github/workflows/publish-browser-extension.yml',
    '.github/workflows/publish-companion.yml',
    'apps/agent-co-space/native-host-config.ts',
    'assets/cospace-icon.svg',
    'release/agent-co-space-version.json',
    'release/browser-extension-version.json',
    'scripts/e2e-companion.mts',
    'scripts/generate-agents.mts',
    'scripts/generate-mcp-contract.mts',
    'scripts/generate-locales.mjs',
    'scripts/generate-popup-tokens.mts',
    'scripts/lib/companion-bridge-protocol.mts',
    'scripts/verify-extension-package.mts',
  ],
  prefixes: [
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

function matches(files: readonly string[], paths: CheckPaths): boolean {
  return files.some(
    (file) =>
      paths.files?.includes(file) || paths.prefixes.some((prefix) => file.startsWith(prefix)),
  );
}

export function prChecks(files: readonly string[]) {
  const sharedChanged = matches(files, everyCheck);
  return {
    migration: sharedChanged || matches(files, migration),
    sending: sharedChanged || matches(files, sending),
    extension: sharedChanged || matches(files, extension),
  };
}

if (import.meta.main) {
  const [base, merge] = process.argv.slice(2);
  if (!base || !merge || ![base, merge].every((sha) => /^[a-f0-9]{40}$/u.test(sha))) {
    throw new Error('Usage: node scripts/check-pr-scope.mts <base SHA> <merge SHA>');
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
  for (const [check, required] of Object.entries(prChecks(changed))) {
    console.log(`${check}=${required}`);
  }
}
