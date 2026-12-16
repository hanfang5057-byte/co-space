/**
 * PR guard rules shared with the delivery checks. Keeping them out of the
 * guard CLI avoids an import cycle with `delivery-github`'s admission lookup.
 */

export const PROTECTED_PREFIXES = [
  '.agents/skills/',
  'packages/agent-contract/',
  'packages/skill-install/',
  'apps/agent-co-space/installer/',
  'apps/cospace-companion/src/update/',
  '.github/',
  'release/',
  'install/',
  'apps/cospace-companion/contract/',
  'apps/cospace-companion/skill/',
  'scripts/publish-',
  'scripts/check-',
  'scripts/verify-',
  'scripts/agent/',
  'scripts/lib/',
] as const;

export const PROTECTED_FILES = [
  'test/agent-delivery.test.ts',
  'test/agent-delivery-github.test.ts',
  'test/agent-identity.test.ts',
  'test/agent-approval.test.ts',
  'test/agent-batch.test.ts',
  'apps/cospace-companion/tests/contract.rs',
  'test/dsh-route-auth.test.ts',
  'packages/host-api/src/index.ts',
  'packages/transport-http/http-handler.ts',
  'adapters/dsh/index.ts',
  'test/agent-queue.test.ts',
  'test/agent-release-issues.test.ts',
  'adapters/dsh/server/local-space.ts',
  'adapters/dsh/server/user.ts',
  'docs/agent-automation.md',
  'docs/agent-prompts.md',
  'scripts/sync-install-commands.mts',
  'scripts/site-install-policy.mts',
  'scripts/companion-contract.mts',
  'scripts/sign-companion-update.mts',
  'apps/agent-co-space/native-host-config.ts',
  'apps/cospace-companion/src/install.rs',
  '.nvmrc',
  '.prettierrc.json',
  'AGENTS.md',
  'apps/cospace-companion/AGENTS.md',
  'docs/releasing.md',
  'eslint.config.mjs',
  'package.json',
  'package-lock.json',
  'tsconfig.json',
  'packages/review-core/tsconfig.json',
  'scripts/e2e-companion.mts',
  'test/check-coverage.test.ts',
  'test/check-pr-scope.test.ts',
  'test/agent-pr-guard.test.ts',
  'test/architecture-dependencies.test.ts',
  'test/kernel-purity.test.ts',
] as const;

// gh GraphQL and REST expose different login formats for the same App.
export function agentRole(login: string) {
  const match =
    /^(?:app\/(cospace-issue-agent|cospace-reviewer-agent)|(cospace-issue-agent|cospace-reviewer-agent)\[bot\])$/iu.exec(
      login,
    );
  return (match?.[1] ?? match?.[2])?.toLowerCase();
}

export function isProtectedPath(file: string): boolean {
  const normalized = file.replaceAll('\\', '/').replace(/^\.\//, '');
  return (
    PROTECTED_FILES.some((protectedFile) => protectedFile === normalized) ||
    PROTECTED_PREFIXES.some((prefix) => normalized.startsWith(prefix)) ||
    /^scripts\/[^/]*release[^/]*$/u.test(normalized)
  );
}

export function reviewedHead(body: string, head: string) {
  return (
    /^[a-f0-9]{40}$/u.test(head) &&
    body.trimEnd().endsWith('\n<!-- cospace-reviewed ' + head + ' -->')
  );
}
