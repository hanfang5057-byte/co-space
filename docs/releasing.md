# Release runbook

## Prepare and promote

1. Land feature work on `dev` through a squash PR or a local merge. Run
   `npm run check` on the resulting merge commit before pushing a local merge
   to `dev`. All changes reach `main` through a PR.
2. Run the seam suite against the DSH host release you intend to support next:
   `DSH_INSTALL_DIR=<the host's CLI package or source checkout> npm run check:case -- test/dsh-seams.test.ts`.
   Record the result in `CHANGELOG.md`, name that release on every install surface
   and in `test/dsh-engine.test.ts`, and re-run it after the version change. A run
   that skips its seam checks only covers the isolated-host smoke check, so verify
   a host that ships no source layout by launching it.
3. Prepare each product's version change from current `dev` and land it there.
   Choose the version commands from the table below. They synchronize the
   version marker and the corresponding product files.
4. From `dev`, manually dispatch [Promote and publish release](../.github/workflows/release.yml).
   It verifies the current `dev` SHA, creates its snapshot PR, waits for
   **Verify workspace (ubuntu-latest, Node 24)**, and squash-merges into `main`.
   Use the workflow's snapshot PR.
5. Check each product's publisher result before treating its version as
   published. Normal promotion makes the `dev` and `main` file trees identical.
   Bring any exceptional change on `main` back to `dev` separately before the
   next promotion.

Agent-maintained issues enter `release:pending` when their PR merges to `dev`.
The final promotion job checks the exact dev and main snapshots and closes only included issues after promotion and required publishing succeed. Protected or host-specific work stays open until its manual
verification is complete. Tracking issues stay manual.

## Product publishers

| Product | Version marker and commands | Publisher |
| --- | --- | --- |
| DSH plugin | [release/npm-version.json](../release/npm-version.json), `npm run bump:dsh` or `npm run version:dsh -- <version>`, then `npm run check:dsh-version` | [Publish DSH plugin](../.github/workflows/publish-dsh.yml) runs when the marker changes on `main`. Promotion waits for this publisher. |
| Browser extension | [release/browser-extension-version.json](../release/browser-extension-version.json), `npm run bump:browser-extension` or `npm run version:browser-extension -- <version>`, then `npm run check:browser-extension-version` | Manually dispatch [Publish CoSpace Browser Extension](../.github/workflows/publish-browser-extension.yml) from `main`. It requires the Rust Companion end-to-end acceptance before submitting the verified ZIP. |
| Rust Companion | [release/agent-co-space-version.json](../release/agent-co-space-version.json), `npm run bump:browser-companion` or `npm run version:browser-companion -- <version>`, then `npm run check:browser-companion-version` | [Build browser Companion assets](../.github/workflows/build-companion.yml) runs on manual dispatch or on a push to `release/companion-*`. It publishes immutable GitHub Release assets under `browser-companion-v<version>`. Deploy those assets using the [EdgeOne Makers runbook](edgeone-makers-deployment.md). |

The DSH host compatibility floor has its own commands. Use
`npm run set:dsh-floor -- <version>` or `npm run set:dsh-floor -- --installed`
to change it, and `npm run check:dsh-floor` to check its version surfaces.

The [platform compatibility workflow](../.github/workflows/ci-platforms.yml)
runs weekly and on demand. It covers Node 22, macOS and Windows outside the
required promotion check.

The DSH publisher uses npm Trusted Publishing. Submit the first Chrome Web
Store listing manually in the Chrome Web Store Developer Dashboard. Later
workflow runs submit the ZIP for Google review.
