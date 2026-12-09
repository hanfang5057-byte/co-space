# Release process

## Promote and publish

1. Merge completed feature work into `dev` and make sure its product release intent files contain the intended versions. A changed marker opts that product into the next publication; no marker change means no product upload.
2. In GitHub Actions, run **Promote and publish release** using the `dev` branch. The workflow creates a clean snapshot branch based on `main`, opens a promotion PR with the release GitHub App, waits for the required CI check on that exact PR, and squash-merges it.
3. Only products whose release markers changed are published. The merge event starts their publisher workflows; the release run waits for each one and reports its result. Site and market changes start Pages deployment through the existing path trigger.

The **Promote and publish release** workflow must exist on the default branch for GitHub to offer manual runs. On first setup, merge the workflow into `main` through a squash PR titled `release: promote dev snapshot <full-dev-sha>`; after that, start a release from the Actions page and select `dev` as the branch.

The promotion uses squash merge, so branch commit histories will differ. That is expected. The promotion commit records the source `dev` SHA as its title; this lets the next release compare both branches against the same previous snapshot, despite their different histories. When the promoted `main` and `dev` file trees are equal, no follow-up merge back to `dev` is needed. If a fix is made directly on `main`, bring that specific change back to `dev` before the next promotion.

Release pull requests and the promotion workflow use the single-runner Ubuntu Node 24 CI gate. The slower Node 22, Windows, and macOS compatibility matrix runs weekly and on demand through **CI platform compatibility**; it does not hold up releases.

## Market mirror verification

Pages deployment success means the site was built and deployed. Market mirror convergence runs separately in **Verify market mirrors**, so a stale CDN cache cannot turn a successful site deployment or product publication into a failure. The mirror workflow retries for up to five minutes and can be run again from GitHub Actions.

## One-time setup

- Configure the release GitHub App ID as `COSPACE_RELEASE_APP_ID` and its private key as `COSPACE_RELEASE_APP_PRIVATE_KEY`. The App needs repository contents and pull request write access so its PR event starts CI and its squash merge starts only the opted-in publisher workflows.
- Configure the Chrome Web Store credentials as repository secrets: `CWS_PUBLISHER_ID`, `CWS_EXTENSION_ID`, `CWS_CLIENT_ID`, `CWS_CLIENT_SECRET`, and `CWS_REFRESH_TOKEN`.
- Keep npm Trusted Publishing configured for the existing DSH and MCP Companion workflow filenames; do not rename those workflows without updating the npm trusted publisher configuration.
