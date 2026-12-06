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

The browser extension build is available for local packaging. Do not describe it as distributed or supported on a target browser until its clean-profile and target-browser checks have actually run.

## Retired Local Server package

The former `agent-co-space` Local Server app, JavaScript runtime, workflow, CLI, and installer have been removed from this workspace. Its published npm versions and existing user data are preserved; this repository no longer builds or releases that product. Do not follow old Local Server release instructions or unpublish historical package versions.

## Historical release records

Older release notes and Local Server/Desktop plans are retained as historical records. They do not define current workspace packages, installation commands, runtime lifecycle, or platform support. Current host and storage boundaries are in [09](09-host-adapters-architecture.md); DSH in-process composition is in [32](32-dsh-plugin-in-process-architecture.md).
