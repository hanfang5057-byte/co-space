# Release Process

The active products are the DSH plugin and Node.js Local Server. The private workspace root is never published. Build, verify, and publish each product from its own package workflow; never hand-publish around a failed workflow or edit generated `dist/` output.

## Release workflows

| Product | Package | Version source and trigger | Workflow |
| --- | --- | --- | --- |
| DSH plugin | `dsh-plugin-space` | `adapters/dsh/package.json` and `release/npm-version.json`; merge the intended version to `main` | `.github/workflows/publish-dsh.yml` |
| Local Server | `agent-co-space` | `apps/local-server/package.json` and explicit `release/local-server-version.json`; merge both to `main` | `.github/workflows/publish-local-server.yml` |

Both workflows run checks, stage and verify package contents, publish with npm provenance, and confirm the registry version and dist-tag. The first public publish of unscoped `agent-co-space` sets `--access public` so npm can attest the new package. An already-published version is accepted only when its registry integrity matches the locally staged tarball. DSH publication syncs market metadata only for stable releases and creates an annotated GitHub release. RC releases use the repository token for their GitHub tag/release; only stable market synchronization requests the release GitHub App token. Prereleases use the `rc` npm dist-tag; stable releases use `latest`. Both workflows reject any prerelease that resolves through `latest`. Versions must increase and tags must never be moved or reused. DSH publication is triggered only by `release/npm-version.json`, so workflow and documentation changes cannot accidentally retry a previously published version with altered contents.

## Install-command policy

Every surface that tells a user how to install the DSH plugin — `apps/site/index.html`, `adapters/dsh/README.md`, and the manual RC steps in this document — names an exact version. `npm run sync:install-commands` rewrites those commands from `release/npm-version.json`; `node scripts/sync-install-commands.mjs --check` fails on drift and runs inside `npm run verify:dsh-package`, so a release cannot publish while a surface advertises a different version or a floating dist-tag.

Floating tags are banned because they are unsafe on the package manager DSH installs with. `dsh plugin add` resolves through pnpm, and pnpm 11 enables a `minimumReleaseAge` supply-chain policy by default. While the version behind a tag is inside that window, pnpm 11.28.5 does not fall back to the newest acceptable version: it resolves to the **lowest** published version. For this package that is `0.0.0-stage`, a deprecated staging placeholder published with a truncated tarball, so the previously documented `@rc` install command failed with `ERR_PNPM_TARBALL_EXTRACT: Unexpected end of TAR archive at offset 2560` for a full day after `0.2.3-rc.1` shipped. pnpm excludes an explicit version from the age policy, which is why the pinned form works immediately. Treat `0.0.0-stage` as unreachable: never reference it, never try to republish or move it.

`scripts/verify-tarball.mjs` validates the published container — gzip framing, 512-byte block alignment, per-header checksums, and the mandatory end-of-archive terminator — for the tarball `npm run pack:dsh` stages and for any tarball already present in `dist/npm-packages`. A matching `dist.integrity` only proves the registry stored the bytes we sent; it does not prove those bytes are a readable archive, which is how the truncated placeholder shipped undetected.

Pinning alone would let a release pull request advertise a version npm has not approved yet, because the site deploys on merge while staged approval still needs a maintainer. The website command is therefore gated a second time at deploy: `scripts/verify-site-install-command.mjs` rejects a site command that disagrees with `release/npm-version.json`, and with `--wait-for-registry` it waits until npm actually serves that version. `pages.yml` runs it before building, mirroring the Local Server channel check in the same workflow, and `publish-dsh.yml` re-triggers Pages after the release converges. A Pages failure during the staged-approval window is expected: approve the package, then rerun the job.

If a user reports `ERR_PNPM_TARBALL_EXTRACT` immediately after a release, the recovery is to install the exact version (`dsh plugin add dsh-plugin-space@<version>`), not to retry the tag.

## CI release gate

The required pull request checks are Linux with the minimum supported Node.js (`22.22.2`), Linux with Node.js `24`, and Windows with Node.js `22.22.2`. Node.js is a runtime version, not an operating system: the matrix checks selected OS/runtime combinations rather than every possible combination. The package declares `node >=22.22.2`; the floor check protects the minimum supported runtime, Node.js 24 checks a newer major, and Windows checks platform-specific behavior. macOS with Node.js 22.22.2 remains visible as an advisory CI job and does not block a merge when GitHub cannot allocate a hosted runner. Keep the repository ruleset's required status contexts synchronized with those three required matrix jobs.

Each package publishes independently from an explicit release marker merged to `main`. A coordinated release candidate can use the same SemVer prerelease (for example, `0.2.3-rc.1`); the DSH stable tag remains on its prior version. For manual RC acceptance, run `npx -y --prefer-online agent-co-space@rc install --agent workbuddy`, then change the `mcpServers.cospace.args` selector in `~/.workbuddy/mcp.json` from `agent-co-space@latest` to `agent-co-space@rc`; install DSH with `dsh plugin add dsh-plugin-space@0.2.3-rc.1`. Keep the selector on `@rc` during preview. Switch it to `@latest` only after a stable Local Server release exists. Validate both `rc` packages before promoting stable versions. Never move or reuse a published version.

Both npm publish workflows read `NPM_TOKEN` from repository Actions secrets and validate it with `npm whoami` before release work. Use a package-scoped granular token and inject it only into authentication and publish steps. Token-based publishing is temporary while npm account verification blocks Trusted Publisher setup; migrate back to OIDC when the account can create/update trusted publishers. Both workflows reject manual dispatch from refs other than `main` and publish with provenance. npm staged publishing requires a maintainer to approve a staged version with 2FA. Workflows wait up to 20 minutes for the version and expected `rc` tag to become visible, then instruct the release owner to approve and rerun if that window expires. RC workflows also fail if the RC is tagged `latest`; resolve the dist-tag through an authorized npm maintainer session. Do not give the publish token account-management duties: npm rejected dist-tag mutation with 403. The old `@hanfang5057/co-space` package has been deprecated with `Renamed to agent-co-space; install agent-co-space instead.`; preserve its published versions and never unpublish them. The Local Server workflow validates the packed tarball in an isolated install, runs the WorkBuddy installer against a temporary home while checking that unrelated MCP entries survive, and checks the service CLI. Its lifecycle test uses an idle timeout long enough for slow CI startup, then waits past that timeout to verify active MCP/UI sessions keep the daemon alive. Do not advertise an install command as available until the matching npm tag is visible.

## Before a release PR

### DSH

1. Use `npm run bump:dsh -- <version>` only when changing the verified DSH host pin. Plugin package version changes are recorded in `release/npm-version.json`, `adapters/dsh/package.json`, `adapters/dsh/adapter.json`, and the lockfile.
2. Verify the exact DSH host version in a clean profile, including `webServer.register` admission with `auth: 'required'`, peer forwarding, MCP tool registration, and client slots. `npm run check` skips the four host-source checks when no DSH installation is available; package verification does not replace real-host acceptance.
3. Run `npm run check` and `npm run verify:dsh-package`. `node scripts/sync-market.mjs --check` and `node scripts/sync-install-commands.mjs --check` must pass before release; both run inside the package verification.

### Local Server

1. Update `apps/local-server/package.json` and the root lockfile with `npm version <version> --workspace apps/local-server --no-git-tag-version`; write the same version to `release/local-server-version.json` to authorize publication.
2. Run `npm run check`, `npm run build:local`, and `npm run verify-package --workspace apps/local-server`. Install the tarball in an isolated directory/profile and exercise its CLI and stdio MCP under Node.js 22.22.2 or later.
3. Verify the WorkBuddy `runtime` configuration and managed Node path. Check fresh npx resolution with `--prefer-online`, MCP idle exit/relaunch behavior, SSE reconnect, data persistence, and version-conflict handling. Validate Linux/UOS on the actual supported target before claiming compatibility.
4. Configure npm trusted publishing for the Local Server workflow. Release only after the workflow passes and the requested target host/platform checks are recorded.

## Site and external listings

Keep Local Server website installation guidance behind the release gate: merge/deploy its install command only after the intended npm dist-tag resolves to the released package. The Pages workflow waits up to 20 minutes for staged approval and publication. Share an RC DSH plugin by pinning its exact version with `npm run sync:install-commands`; never advertise a floating dist-tag, for the reason in [Install-command policy](#install-command-policy). A DSH release pull request may update the pinned command and `release/npm-version.json` together: Pages waits for the version to become installable instead of publishing a command that fails.

After a stable DSH release converges, update the external [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) listing through its review process. Keep the subdirectory URL, release tarball, description, and verified engine range aligned. The release workflow does not automate this external repository.

## Recovery and retired products

Repair a failed or partial release by rerunning the affected workflow after fixing its cause. A Local Server publication failure after the release marker has merged can be resumed with `gh workflow run publish-local-server.yml --ref main`; the workflow checks registry integrity and dist-tags before publishing, so it safely converges without a version bump. Do not hand-run `npm publish`, create or move tags, or hand-edit `market/index.json`; `node scripts/sync-market.mjs` is reserved for metadata recovery when the workflow cannot produce correct metadata. Preserve published packages, user data, and backups.

Desktop installers and Rust build workflows are retired on this branch. Their historical release record remains in [21 · Release Automation History](21-release-automation.md); it is not an active release path.
