# Legacy MCP wire-contract reference

This package is a capture harness, not a supported Companion or installer. The
directory also keeps the companion version and native-host constants imported
by the browser extension. The build produces only `dist/mcp-entry.mjs` from the
shared TypeScript MCP entry so `scripts/companion-contract.mts` can record the
historical wire transcript replayed by `apps/cospace-companion/tests/contract.rs`.
Do not point users or installation documentation at it.

For the shipped local connector, read
[the Rust Companion README](../cospace-companion/README.md). For current releases,
see the [release runbook](../../docs/releasing.md).

## Verify the reference contract

From the repository root:

```sh
npm run build:browser-companion
npm run check:companion-contract
npm run check:scope -- companion
```

When the wire contract changes intentionally, build the reference, run
`npm run capture:companion-contract`, and review the `contract.json` diff.
