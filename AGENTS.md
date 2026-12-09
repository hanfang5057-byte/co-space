# Repository Guidelines

## Architecture

- `packages/review-core/` owns host- and storage-independent review rules and use cases. It must not depend on browsers, DSH, UI, transports, storage implementations, or perform I/O.
- `packages/storage-sqlite/` and `packages/storage-indexeddb/` own backend schemas, transactions, mapping, and persistence. Both implement the same kernel storage port and pass the shared contract tests.
- `packages/adapter-contract/` defines the shared Review API and change events. DSH and browser adapters handle host authentication, transport, lifecycle, and capabilities; keep business decisions in the kernel.
- DSH MCP tools, authenticated HTTP/SSE routes, and SQLite profile run in the DSH plugin process; do not start a second DSH service. The browser extension is a separate path: its MCP Companion uses a user-private local IPC bridge to the extension, not a second review kernel.
- The kernel owns persisted resource IDs. CoSpace generates operation IDs for normal Agent writes; callers may provide a stable ID to replay an uncertain write. Persist results transactionally. Suggestions require user acceptance; send comments only after explicit user action.
- Keep DSH profiles single-writer. DSH routes use `ctx.webServer.register` with `auth: 'required'` and forward the admitted peer to host identity lookup. DSH and browser data profiles remain separate.
- Keep legacy discovery, backup, validation, conflict checks, and imports in dedicated migration scripts. Never overwrite or delete source data; migrations must be safe to retry.
- Local Server, Desktop, and Rust implementations are not part of the current workspace. Do not infer active product behavior from external historical material.

## Development and release

Use Node.js 22.22.2 or later. Run `npm install`, `npm run check`, `npm run build:dsh`, `npm run build:browser-extension`, and `npm run verify:dsh-package`. Run `npm run check:theme` after shared UI style changes. Build the browser Companion with `npm run build:browser-companion` when its entry point changes. Build outputs are scoped to their owning product: the DSH package is `adapters/dsh/dist`, the site is `apps/site/dist`, the unpacked browser extension is `apps/browser-extension/dist/unpacked`, and release tarballs are under `artifacts/npm-packages`. Link a DSH development profile to `adapters/dsh/dist`; do not use the retired root `dist/dsh-plugin` path. Do not edit generated bundles or build output directories by hand, or publish from the private workspace root. Keep product version surfaces aligned; do not describe an unreleased version as published. Preserve user data and previously published packages.

`release/npm-version.json`, `release/browser-extension-version.json`, and `release/agent-co-space-version.json` are release intents: a marker present on `main` opts that product into publishing, and a missing marker keeps its publish workflow dormant. Ordinary builds must not require a marker, and changing one product's marker must not publish another. npm cannot create a package through Trusted Publishing, so a product's first version is published manually before its workflow takes over.

Use **squash merge** when merging pull requests into this repository. Do not create merge commits or use rebase merge for PRs.

## TypeScript best practices

Apply these rules whenever modifying TypeScript. Follow the repository's existing ESM and module-resolution conventions, and never lower type strictness.

### Configuration

- Keep `strict: true`; never disable `strictNullChecks` or `noImplicitAny`.
- Enable `noUncheckedIndexedAccess` and handle possible `undefined` when reading `array[i]` or index signatures.
- Enable `useUnknownInCatchVariables` and treat caught values as `unknown`.
- For large projects, enable `skipLibCheck: true` to reduce compile time.
- Preserve the repository's module resolution strategy (currently `NodeNext`); do not mix ESM and CommonJS conventions arbitrarily.

### Type design

- Prefer `interface` for object shapes. Use `type` for unions, intersections, tuples, and mapped types.
- Do not use `any`. Use `unknown` for values whose type is not known, then narrow them with type guards before use.
- Do not use `as` assertions to bypass validation of external data. Use the narrowest possible assertion only when the type is already known and control-flow narrowing cannot express it.
- Prefer discriminated unions for multi-state objects, with a shared literal field and exhaustive `switch` handling.
- Do not add unused generic type parameters.
- Use `() => void`, not `() => any`, for callbacks whose return value is ignored.

### Boundaries and validation

- Treat data from `JSON.parse`, HTTP, environment variables, and `localStorage` as `unknown`.
- Validate data at trust boundaries at runtime (for example, with Zod or Valibot); prefer a validation library already used by the project.
- Only validated data may enter business logic. Do not cast external data directly to an application type with `as MyType`.

### Coding conventions

- Use `lowerCamelCase` and `UpperCamelCase`; avoid all-uppercase abbreviations.
- Add `/** */` documentation to public types and primary functions explaining their purpose. Document fields at their type definition.
- Prefer immutable updates with `toSorted`, `structuredClone`, or spread syntax; avoid unintended mutation of shared data.
- Use `??` and `?.` for nullish values instead of verbose `||` and `&&` fallbacks.
- Handle the error path of every asynchronous call; do not leave floating Promises.
- Prefix genuinely unused parameters with `_`; do not use the prefix to hide a parameter that should be used.

### Tooling and verification

- Use EditorConfig, ESLint with typescript-eslint, and Prettier; keep linting and formatting responsibilities separate, and enable automatic fixes on save where supported.
- Before committing TypeScript changes, pass `tsc --noEmit`, ESLint, and Prettier checks using the repository's configured commands.

### Agent execution

- After changing TypeScript code, run the type check and lint. Never disable a rule to make an error disappear.
- Do not add dependencies unless necessary; prefer validation and tooling libraries already in the project.
- Avoid broad reformatting unrelated files; keep changes focused.

## Internationalization

- `packages/locales/review/{en,zh}.json` and `packages/locales/extension/{en,zh}.json` are the only editable UI translation catalogs. Add every new user-visible string to both languages; do not hardcode translated UI copy or duplicate it in a host-specific file.
- Keep keys stable and namespaced by source catalog. Keep placeholder names and order identical across `en` and `zh`; do not translate runtime values such as document names, commands, IDs, or versions.
- Run `npm run generate:locales` after catalog changes. It validates the catalogs and regenerates the Chrome message map and `_locales` files. Do not hand-edit generated locale files or `dist/` output.
- DSH selects the active language through its host locale service (`ctx.locale.register`/`bind`). The browser extension uses Chrome i18n (`chrome.i18n.getMessage`, `default_locale: en`, `_locales/en` and `_locales/zh_CN`). Do not add a separate browser locale detector, persisted language preference, or language switch.
- `npm run check:locales` validates locale key/placeholder parity and manifest localization. `npm run check` runs this check as part of precheck.

## Diagnostics

Use `packages/diagnostics/`. Emit named events with stable error codes, validated fields, and `faultDomain` (`core`, `edge`, `external`, or `unknown`). Never log document/comment content, suggestions, prompts, tool arguments/results, credentials, cookies, local paths, full URLs, or raw exception messages/stacks. Use safe error mapping; validate correlation IDs and never treat them as authorization. Log operation IDs only when they pass shared UUID validation. Logging must be bounded and best-effort, and must not affect requests or transactions.

DSH uses its host logger. Browser diagnostics stay in a bounded memory buffer until the user chooses to copy/export validated events. MCP stdout is reserved for protocol frames; diagnostics use stderr where available. Do not claim host or platform support without testing it in that host/platform.
