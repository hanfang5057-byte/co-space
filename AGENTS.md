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

Use Node.js 22.22.2 or later. Install dependencies only when needed; use `npm ci` for a clean install and `npm install` when intentionally changing dependencies. Choose validation and builds based on the files changed; do not build unrelated products by default. `npm run check` runs the full workspace checks. For targeted product validation:

- DSH development build: `npm run build:dsh`. Package verification: `npm run verify:dsh-package`, which builds DSH as part of verification; do not run both for the same verification pass.
- Browser extension: `npm run build:browser-extension`.
- MCP Companion: `npm run build:browser-companion`; run `npm run pack:check --prefix apps/agent-co-space` when validating its package.
- Site: `npm run build:site` when site sources change.
- Shared UI styles: `npm run check:theme`.

Build outputs are scoped to their owning product: the DSH package is `adapters/dsh/dist`, the site is `apps/site/dist`, the unpacked browser extension is `apps/browser-extension/dist/unpacked`, and release tarballs are under `artifacts/npm-packages`. Link a DSH development profile to `adapters/dsh/dist`; do not use the retired root `dist/dsh-plugin` path. Do not edit generated bundles or build output directories by hand, or publish from the private workspace root. Keep product version surfaces aligned; do not describe an unreleased version as published. Preserve user data and previously published packages. Use the repository-root `docs/` directory for project plans and design documents when useful, then remove or update temporary documents promptly after the work or decision is complete. Keep product usage information in the relevant `README.md`. The DSH package's `adapters/dsh/package-docs/` is product content and remains in use.

### Publishing

1. Merge finished feature work into `dev` through a squash PR or a local merge followed by a direct push to `dev`. Before pushing a local merge, run `npm run check` against the resulting merge commit; CI also runs on pushes to `dev`. Never push directly to `main`.
2. If publishing a product, create the version change on a branch based on the current `dev` and merge it to `dev` using either path in step 1. The release workflow does not choose or increment versions. Use `npm run bump:dsh`, `npm run bump:browser-extension`, or `npm run bump:browser-companion` to advance a product's patch version. Use `npm run version:dsh -- <version>`, `npm run version:browser-extension -- <version>`, or `npm run version:browser-companion -- <version>` to set an explicit SemVer version. These commands update the release marker and that product's version surfaces. A changed marker opts that product into the next publication; unchanged or missing markers do not publish it. Ordinary builds do not require release markers. The DSH host compatibility floor is separate: use `npm run set:dsh-floor -- <version>` or `npm run set:dsh-floor -- --installed` to change it and `npm run check:dsh-floor` to validate it. Do not use DSH floor commands to change the plugin release version.
3. In GitHub Actions, manually run **Promote and publish release** with the `dev` branch. The workflow creates and merges its own snapshot PR; do not create a separate promotion PR or publish from the private workspace root.
4. The workflow verifies the current `dev` SHA, creates a snapshot PR to `main`, waits for the required **Verify workspace (ubuntu-latest, Node 24)** check, and squash-merges it. The main push then starts only the opted-in product publishers. The release run waits for those publisher workflows and reports their results. Treat a product as published only when its publisher succeeds.
5. Normal promotion makes the `main` and `dev` file trees identical; their commit histories can differ because promotion uses squash merge. Do not merge `main` back to `dev` after a normal release. If a change is made directly on `main`, bring that specific change into `dev` before the next release.

The slower Node 22, Windows, and macOS compatibility checks run weekly and on demand through **CI platform compatibility**; they do not block the release PR. The first publication of an npm package must be done manually because npm Trusted Publishing cannot create a package; after that, its workflow can publish through Trusted Publishing. The browser extension's first Chrome Web Store listing and submission must be completed manually in the Developer Dashboard. Later workflow submissions upload the extension for Google review; the workflow cannot approve or control Google's review and rollout.

Use **squash merge** when merging pull requests into this repository. Do not create merge commits or use rebase merge for PRs.

## TypeScript best practices

Apply these rules whenever modifying TypeScript. Follow the repository's existing ESM and module-resolution conventions, and never lower type strictness.

### Configuration

- Keep `strict`, `noUncheckedIndexedAccess`, `useUnknownInCatchVariables`, and `skipLibCheck` enabled; never weaken strict null or implicit-any checks. Handle possible `undefined` when reading `array[i]` or index signatures, and treat caught values as `unknown`.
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

### Verification and scope

- Before committing TypeScript changes, pass `npm run typecheck`, `npm run lint`, and `npm run format:check`. The PR workflow runs the full `npm run check` suite.
- Use EditorConfig, ESLint with typescript-eslint, and Prettier; keep linting and formatting responsibilities separate, and enable automatic fixes on save where supported. Never disable a rule to make an error disappear.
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
