# Release runbook

## Branches and hotfixes

`main` is the only long-lived branch. Create short-lived `feat/...` or `fix/...`
branches from `main` and open a PR back to `main`. Squash-merge after the required
CI checks pass. A hotfix follows the same path; there is no separate `dev` branch
to synchronize.

Pull requests run the workspace CI before merge. Merging code or a version bump
does not publish anything.

## Candidate and publication

Publication has two separate manual decisions:

1. **Prepare a candidate.** From the current `main` commit, manually run the
   product's `Prepare: ... candidate` workflow. It builds the final bytes, runs
   the product acceptance, records the commit, SHA-256 digests and persisted
   migration versions in `release-candidate.json`, and stores everything in a
   draft GitHub Release. It creates no Git tag and publishes nothing.
2. **Approve with a protected product tag.** Push an annotated tag pointing to
   the exact candidate commit:
   - `dsh-v<version>`
   - `companion-v<version>`
   - `extension-v<version>`

   Tag rules allow only maintainers to create these tags and block updates and
   deletions. The tag is the publication approval. The workflow checks that the
   tag is reachable from `main`, matches the version marker and candidate, and
   that every asset matches the manifest and its build provenance.

A missing candidate, a moved or lightweight tag, a version mismatch, or a changed
asset fails closed. The publisher never rebuilds a missing or mismatched
candidate. Retry the same tag only to finish an interrupted publication from the
same bytes. To change bytes or fix a failed candidate, advance the product version
and prepare a new candidate.

The Companion prepare and publish workflows require a completed successful `CI`
workflow run for the exact commit before writing a draft or publishing a Release.
Missing, failed, cancelled, in-progress or other-commit CI runs block; pending runs
are awaited until the step timeout.

| Product           | Version marker                           | Prepare on `main`                      | Approve and publish                                                                                                                                                                             |
| ----------------- | ---------------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| DSH plugin        | `release/npm-version.json`               | `Prepare: DSH candidate`               | Push `dsh-v<version>`. `Release: DSH plugin` publishes the exact tarball through npm Trusted Publishing and then makes the prepared GitHub Release public.                                      |
| Browser extension | `release/browser-extension-version.json` | `Prepare: Browser extension candidate` | Push `extension-v<version>`. `Release: Browser extension` verifies the prepared candidate and makes its GitHub Release public with the exact ZIP; upload that ZIP to Chrome Web Store manually. |
| Rust Companion    | `release/cospace-companion-version.json` | `Prepare: Companion candidate`         | Push `companion-v<version>`. `Release: Companion` makes the prepared, signed draft Release public without recompiling or re-signing.                                                            |

Chrome Web Store submission remains manual: after the protected tag publishes
the GitHub Release, upload the exact `cospace-browser-extension-v<version>.zip`
from that Release in the Chrome Web Store Developer Dashboard. Store review and
rollout remain controlled by Google; a public GitHub Release records the exact
artifact, not store approval.

When a product release workflow succeeds, `Deploy: Site` only rebuilds for a
Companion release, because the site serves the Companion downloads and
installers. It validates that the upstream run is a same-repository push of a
canonical Companion release tag (`companion-v*`) from its publishing workflow,
and that the annotated tag still points at the published commit. It then sends a
POST request to the EdgeOne Makers deploy hook so the site publishes the new
downloads. DSH plugin and browser-extension releases do not trigger a site
rebuild: the page resolves the latest stable DSH version from the npm registry
in the browser, the version bump PR does not edit site files, and the site no
longer hosts the extension ZIP. Site changes on `main` (site sources, assets,
installers, brand assets, or site build scripts) also trigger the workflow. A
manual `Deploy: Site`
dispatch is accepted only from `refs/heads/main`. Configure the hook URL as the
repository secret `EDGEONE_DEPLOY_HOOK_URL`, disable per-commit automatic Makers
builds, and see [EdgeOne Makers deployment](edgeone-makers-deployment.md). An
HTTP 2xx means Makers accepted the request, not that production updated: verify
the deployed `site-release.json` and rendered pages afterwards.

After a candidate draft is prepared, maintainers can verify it and create the
annotated local tag with:

```sh
npm run release:tag -- <dsh|companion|extension> [version]
```

Add `--push` to push the tag immediately after verification. The command resolves
one GitHub repository from the effective Git fetch/push targets (including configured URL rewrites), passes it to every GitHub
API and provenance check, rejects mismatched Git targets, checks the draft
release identity, manifest, exact asset bytes, GitHub provenance, candidate
version marker and tag-triggered publisher workflow, refuses existing tags,
verifies the candidate commit is reachable from `origin/main`, and creates the
annotated tag at that exact commit. Pushing the protected tag remains the
publication approval.

A draft extension candidate is only compatible with the tag-triggered publisher
when the tag points to a commit that contains `.github/workflows/publish-browser-extension.yml`'s `extension-v*` trigger, and when the draft's `targetCommitish`, `release-candidate.json` `commit`, and provenance all equal that same commit. A draft prepared before that workflow reached `main` (including the unreleased `extension-v0.1.9` draft from `8cf0db27`) cannot be approved by tagging its old commit or by pointing the tag at a newer commit:

- Confirm no protected tag exists first (`git ls-remote --tags origin extension-v<version>` is empty).
- To replace the unreleased draft, delete it with `gh release delete extension-v<version> --yes`, run `Prepare: Browser extension candidate` from current `main`, then verify its draft target, manifest commit, and provenance match the commit to tag before pushing `extension-v<version>`.
- Otherwise advance the extension version and prepare a new candidate from current `main`.
- Never move or delete a protected tag, rewrite a candidate manifest SHA, or weaken provenance verification.

Historical releases keep their existing names (`v*`, `browser-companion-v*`, and
`browser-extension-v*`). Do not move or delete those tags. New releases use the
three product-scoped prefixes above. The site asset fetch accepts legacy
Companion tags when rebuilding older published versions.

Releases do not add labels or close issues. Close related issues manually once
their acceptance and release checks are complete. Releases do not delete user
data; persisted migration versions in the candidate manifest are for
compatibility checks and rollback planning.

## Version preparation

Choose the product-specific version command and open a normal PR to `main`:

| Product           | Commands                                                                                                                             |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| DSH plugin        | `npm run bump:dsh` or `npm run version:dsh -- <version>`, then `npm run check:dsh-version`                                           |
| Browser extension | `npm run bump:browser-extension` or `npm run version:browser-extension -- <version>`, then `npm run check:browser-extension-version` |
| Rust Companion    | `npm run bump:browser-companion` or `npm run version:browser-companion -- <version>`, then `npm run check:browser-companion-version` |

The DSH host compatibility floor has its own commands:
`npm run set:dsh-floor -- <version>` or `npm run set:dsh-floor -- --installed`,
checked by `npm run check:dsh-floor`.
`adapters/dsh/README.md` is copied into the candidate tarball and is synchronized
with the candidate floor even when the manifest floor is already at the target;
`npm run verify:dsh-package` rejects a candidate whose packaged README disagrees
with `engines.dsh`. The root README and site copy describe the published release
and are updated separately once the compatible plugin artifact is available.

The DSH version commands also pin concrete install commands and preserve
`@<version>` placeholders. The Companion commands update the marker, Cargo
files and generated MCP artifacts using the requested version. Install workspace
dependencies before running them. Use `npm run sync:dsh-version` or
`npm run sync:browser-companion-version` to repair drift without advancing the
marker. The Companion generator leaves `contract/contract.json` at its
`<companion-version>` placeholder for `initialize.serverInfo.version`.
`npm run check:companion-contract` validates that placeholder and the marker,
while the Rust contract replay requires the compiled Companion to report the
marker version exactly.

## Required product acceptance

Ordinary workspace tests may skip unavailable hosts. Read the skip reason. A
skipped check never counts as passed. The prepare workflows record the checks
actually completed for the candidate.

| Product   | Required evidence and local invocation                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| DSH       | Candidate acceptance validates the packed tarball, its package identity and entry files, and the six source seam tests. Set `COSPACE_DSH_INSTALL` to the absolute DSH source root and run `node scripts/check-scope.mts release dsh <packed.tgz>`. Set `COSPACE_DSH_RUNTIME` to the matching installed `@deepseek-ai/dsh` package directory and `COSPACE_DSH_RUNTIME_REQUIRED=1` to also boot an isolated profile with the extracted candidate tarball, then load the candidate through the real Web client module loader and Cordis service boundary. That boundary executes the served candidate bundle, requires every declared injected client package to load, requires the candidate's injected services and registered CoSpace slots/locale namespace to be live, exercises the authenticated review route, and reads the document back after a restart. `COSPACE_DSH_SHA` binds the source checkout used by the seam checks; `COSPACE_DSH_RUNTIME_TARBALL` plus `COSPACE_DSH_RUNTIME_INTEGRITY` bind the installed runtime tree to the immutable npm tarball integrity, and the evidence records the source version/SHA separately from the actual runtime version/integrity. The trusted host pins for both the minimum (`engines.dsh` floor) and current roles live in `release/dsh-hosts.json`: version, source ref/SHA, and npm tarball integrity. The prepare workflow uses the current pinned source for seam acceptance; the publish workflow runs the two roles in a read-only job without OIDC or write permission, checks each checkout and npm runtime against the policy, uploads candidate-bound evidence, and the separate publish job downloads the candidate and evidence again, verifies both roles against the policy, and only then runs npm publish. Updating a supported host means updating both the plugin floor (when applicable) and `release/dsh-hosts.json`. The read-only `Rehearsal: DSH host verification` workflow runs on manual dispatch and on pull requests touching DSH release acceptance: it stages an ephemeral candidate from the dispatched or pull-request commit, runs both host acceptances plus evidence verification, and never publishes. |
| Extension | Rust Companion end-to-end acceptance builds and verifies the packaged extension archive before the ZIP is staged.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Companion | The prepare workflow waits for a completed successful CI run on the exact `main` commit. On every natively built platform it installs the candidate registration in an isolated home, verifies the manifest/registry and `doctor`, replays an MCP document read through the installed host bridge, checks cleanup and writes candidate-bound evidence; missing or mismatched evidence blocks packaging and external writes (`linux-arm64` is cross-built only and explicitly marked with no native evidence). The candidate job re-verifies every accepted digest and evidence file, restores the artifact execute bit, runs the extension bridge and `doctor` against the accepted `linux-x64` binary, then verifies every generated archive and skill digest before storing the draft. Publishing re-verifies the candidate manifest, provenance and completed same-commit CI before making the Release public, and never rebuilds, re-signs or replaces candidate bytes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |

DSH command responsibilities are intentionally separate:

- `npm run check` is the full workspace gate. Its `precheck` lifecycle covers
  generated outputs, install commands, and architecture;
  its tests and coverage cover the package behavior.
- `npm run verify:dsh-package` builds the DSH package and verifies the staged
  package contents and in-process lifecycle. It also accepts
  `--package-root <extracted-package>` to verify the package extracted from a
  candidate tarball, which is how release acceptance rejects plain text, wrong
  packages, and damaged entries before any host or publish step. It does not
  repeat unrelated workspace gates.
- `npm run pack:dsh` packages only after `npm run check` and
  `npm run check:dsh-version`; the DSH prepare workflow enforces that order and
  then runs the pinned DSH seam acceptance. Publishing verifies the exact
  prepared candidate in a separate read-only job on the declared minimum and
  current supported DSH hosts from `release/dsh-hosts.json`, fails closed for a
  missing host, failed injected client module or loader boundary, broken
  registration, failed client load or mismatched bytes, and uploads
  candidate-bound evidence. The publish job, which is the only job with OIDC and
  write permissions, re-downloads the candidate and evidence, verifies both
  roles against the checked-in host policy, and publishes only the tarball whose
  digest the evidence recorded. It never rebuilds the candidate; the same
  separate read-only `Rehearsal: DSH host verification` workflow stages an
  ephemeral candidate and never runs the publish job.

The `CI: Platform compatibility` workflow still runs weekly and on demand,
separately from PR checks. It covers Node 22.22.2 on Ubuntu, macOS and Windows
plus Companion checks on macOS and Windows.
