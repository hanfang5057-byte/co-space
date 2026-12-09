# Release process

## Promote and publish

1. Merge completed feature work into `dev` and make sure its product release intent files contain the intended versions. A changed marker opts that product into the next publication; no marker change means no product upload.
2. In GitHub Actions, run **Promote and publish release** using the `dev` branch. The workflow checks the exact `dev` commit with the blocking CI gate, creates a clean snapshot branch based on `main`, opens a promotion PR for that verified snapshot, and squash-merges it after the checks pass.
3. The workflow publishes only products whose release marker changed between the previous `main` and the promoted `dev` commit. It then deploys the site and reports each product workflow's result.

The **Promote and publish release** workflow must exist on the default branch for GitHub to offer manual runs. On first setup, merge the workflow into `main` through a squash PR titled `release: promote dev snapshot <full-dev-sha>`; after that, start a release from the Actions page and select `dev` as the branch.

The promotion uses squash merge, so branch commit histories will differ. That is expected. The promotion commit records the source `dev` SHA as its title; this lets the next release compare both branches against the same previous snapshot, despite their different histories. When the promoted `main` and `dev` file trees are equal, no follow-up merge back to `dev` is needed. If a fix is made directly on `main`, bring that specific change back to `dev` before the next promotion.

Release pull requests and the promotion workflow use the single-runner Ubuntu Node 24 CI gate. The slower Node 22, Windows, and macOS compatibility matrix runs weekly and on demand through **CI platform compatibility**; it does not hold up releases.

## Market mirror verification

Pages deployment success means the site was built and deployed. Market mirror convergence runs separately in **Verify market mirrors**, so a stale CDN cache cannot turn a successful site deployment or product publication into a failure. The mirror workflow retries for up to five minutes and can be run again from GitHub Actions.

## One-time setup

- Configure the Chrome Web Store credentials as repository secrets: `CWS_PUBLISHER_ID`, `CWS_EXTENSION_ID`, `CWS_CLIENT_ID`, `CWS_CLIENT_SECRET`, and `CWS_REFRESH_TOKEN`.
- Keep npm Trusted Publishing configured for the existing DSH and MCP Companion workflow filenames; do not rename those workflows without updating the npm trusted publisher configuration.
