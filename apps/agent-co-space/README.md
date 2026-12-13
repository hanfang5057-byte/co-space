# CoSpace MCP Companion legacy reference

This Node.js package supplies the reference MCP responses for the Rust
Companion's wire contract. For end-user setup, see the
[Rust Companion installation guide](../cospace-companion/README.md).

## Verify the contract

From the repository root:

```sh
npm run build:browser-companion
npm run check:companion-contract
cargo test --locked --manifest-path apps/cospace-companion/Cargo.toml --test contract
```

The [capture script](../../scripts/companion-contract.mts) records the reference
responses and the [Rust contract test](../cospace-companion/tests/contract.rs)
replays them. When the wire contract changes intentionally, run
`npm run capture:companion-contract` after building the reference and review the
updated fixtures.

For historical package and installer details, see the
[archived Node.js guide](../../docs/archive/node-companion-installation.md).
For current product releases, see the [release runbook](../../docs/releasing.md).
