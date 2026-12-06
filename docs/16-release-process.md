# Release process

The current product entries are the DSH plugin and browser extension. The private workspace root is never published. Do not edit generated `dist/` output by hand or claim an artifact is released before its registry or store entry is verified.

## Current workspace checks

Node.js 22.22.2 or later is required. Run:

```sh
npm install
npm run check
npm run build:dsh
npm run verify:dsh-package
npm run build:browser-extension
```

The DSH package has its own release marker and workflow. Follow the exact-version, staging, integrity, and npm Trusted Publisher checks in `.github/workflows/publish-dsh.yml` and `scripts/npm-release.mjs`. A stable DSH release also updates market metadata and the website. Never reuse or move a published package version.

Install syntax: `dsh plugin add dsh-plugin-space@<version>`. Confirm the intended package version in `release/npm-version.json` and its registry status before sharing a release command.

The browser extension and MCP Companion have independent version intents and release workflows. `release/browser-extension-version.json` triggers `.github/workflows/publish-browser-extension.yml`, which checks and builds only the extension, then publishes an immutable `browser-extension-vX.Y.Z` tag and GitHub Release with the extension ZIP and SHA-256 sidecar. `release/agent-co-space-version.json` triggers `.github/workflows/publish-agent-co-space.yml`, which checks and publishes `@hanfang5057/agent-co-space` to npm with Trusted Publishing and verifies the registry result. Configure npm Trusted Publishing for that package against repository `hanfang5057-byte/co-space` and workflow `.github/workflows/publish-agent-co-space.yml` before the first Companion release. Re-run the original workflow run for recovery; workflows refuse to reuse conflicting published contents. Chrome Web Store and Edge Add-ons submissions remain future work.

Marker presence is also the opt-in switch for those two products: while `release/browser-extension-version.json` or `release/agent-co-space-version.json` is absent from `main`, its CI artifact checks and publish workflow stay dormant, so a DSH-only release can land the shared code without publishing them. Adding the marker is the release decision; once released, keep it and bump it for the next version.

Each artifact has its own monotonically increasing version. Run `npm run bump:browser-extension` or `npm run bump:browser-companion` to increment that artifact's patch version; use the matching `version:*` command to set one explicitly. Ordinary builds do not consume release versions. The extension marker synchronizes its manifest, private package metadata and runtime version. The Companion marker synchronizes its npm package and its MCP/Native Host runtime version. The bridge uses the shared `BRIDGE_PROTOCOL_VERSION` handshake for compatibility rather than comparing product versions. Chrome manifest versions cannot use prerelease suffixes. Check both with `npm run check:browser-extension-version` and `npm run check:browser-companion-version`.

## Retired Local Server package

The former `agent-co-space` Local Server app, JavaScript runtime, workflow, CLI, and installer have been removed from this workspace. Its published npm versions and existing user data are preserved; this repository no longer builds or releases that product. Do not follow old Local Server release instructions or unpublish historical package versions.

## Historical release records

Older release notes and Local Server/Desktop plans are retained as historical records. They do not define current workspace packages, installation commands, runtime lifecycle, or platform support. Current host and storage boundaries are in [09](09-host-adapters-architecture.md); DSH in-process composition is in [32](32-dsh-plugin-in-process-architecture.md).
