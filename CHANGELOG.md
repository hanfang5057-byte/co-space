# Changelog

Changes to the DSH plugin `dsh-plugin-space` and coordinated CoSpace product releases are recorded here. DSH package versions follow Semantic Versioning.

## Unreleased

- Raise the supported DSH floor to `>=0.4.0-rc.1` and drop the 0.3 compatibility branches: resolve workspace main directories through the environment store, reuse blank Sessions by Workspace membership instead of directory equality, declare the split input-trigger and command service packages before their UI packages, and disambiguate duplicate workspace titles in the send target. The packaged README follows the candidate floor and is verified against the real DSH `0.4.0-rc.1` host; published install copy stays on the last released plugin's requirement until the next release.
- Review decision cards now use the shared action-card frame summary, folded text and invalid-details fallback: proposal titles and briefs use the frame's folding, long change explanations collapse with localized controls, and malformed details render the dismiss-only fallback instead of broken actions.

## DSH 0.4.1, Browser extension 0.1.11 and Companion 0.3.9

- DSH plugin and the browser extension share the new manual editing workspace: a custom formatting toolbar and keyboard menu, block handles, slash commands, table and link dialogs, literal and rich-text paste, an outline, word count, and local image insertion and export. Switching between editing and review keeps the reading position, while the toolbar, bottom action bar, outline and comment column adapt from wide to narrow layouts. A fresh workspace now opens an ordinary sample document with preset suggestions instead of a separate onboarding surface.
- DSH review cards now confirm batch decisions against the revision and exact suggestion IDs shown to the user. Document titles can be renamed through one shared title contract, a failed remote read keeps the local draft, conflicting suggestions can be discarded without changing the document, and editing limits say which items still need attention.
- Keep the Companion review link stable across Native Messaging Host restarts.
  Each browser profile keeps its loopback port and a random review locator,
  separately for the development and release hosts; the Host rejects another
  locator even when it reuses that port. If the saved port is unavailable, the
  Host falls back to a fresh loopback port but keeps the locator. An older
  preview port record without a locator is upgraded once at Host startup and
  keeps its port. An already open review page still needs a reload after the
  Host restarts.
- Companion 0.3.9 also includes the 0.3.8 changes: it checks Agent
  configuration against the active environment, improves native host
  diagnostics, and hardens Windows uninstall handling.

## DSH 0.4.0, Browser extension 0.1.10 and Companion 0.3.8

- DSH users on older hosts should upgrade DSH before installing the plugin. Stay on plugin 0.3.7 if the host cannot yet be upgraded.
- Browser extension 0.1.10 improves dark-mode contrast and keeps the popup, workbench and preview themes consistent. Development setup now distinguishes development and release Agent configurations.
- Companion 0.3.8 checks Agent configuration against the active environment, improves native host diagnostics and hardens Windows uninstall handling.

- Raise the DSH host floor to `0.3.0-rc.1` (including `0.3.0` and later): `engines.dsh` is now `>=0.3.0-rc.1`, and the release host policy pins `0.3.0-rc.1` as the minimum and `0.3.0-rc.4` as current. Remove the fallbacks for hosts without `ctx.get`, the unadmitted-peer fallback, and the pre-0.3.0 tool-registration signature allowance.

## Earlier 0.3.x changes

- Finish the Phase 3 persistence boundary: revisions and tree revisions are finalized before strict validation, and values that would overflow JavaScript's safe integer range now roll back atomically. The shared decoder keeps one parser with explicit historical and canonical modes, so current writes reject legacy aliases/defaults, never infer empty context, and preserve legal canonical objects across SQLite and IndexedDB round trips.
- Close the Phase 3 domain-invariant loop: a send's recipient list is now treated as immutable history when a sent comment is deleted, delivery results such as failed or unknown no longer block later Agent processing, and replaying send completion cannot downgrade a processed comment. Both storage adapters now validate the modified domain objects strictly before writing; invalid mutations roll back with `INVALID_DOMAIN_STATE` without losing content, revision, operation replay records, or change publication.
- Make the Review Kernel model the single owner of comment text, anchors, context, suggestion links and send/processing state. The shared domain decoder now validates both SQLite and IndexedDB records, rejects conflicting historical aliases, and normalizes legacy data on read and on the next write without a database version change. Both storage adapters pass the expanded shared contract suite; the compiler architecture gate blocks local domain type guards and unsafe assertions in the persistence boundary.
- Replay a comment send without prompting the assistant a second time when two requests use the same operation ID. If delivery was uncertain, the user can explicitly retry with a new operation ID.
- Store SQLite documents, directory nodes, and instructions in separate rows. A single-document edit uses its document ID and commits the replay result in the same transaction.
- Upgrade both normalized and aggregate SQLite profiles on open. The plugin verifies a backup beside the database, installs the new layout atomically, and keeps the original data readable for recovery. The converter runs independently of the retired review services.
- Offer `npm run migrate:review-kernel-state` for an operator who needs the same conversion offline; it now shares the runtime implementation.
- Record which input chose the data profile at startup: the source (`default`, `config`, or the environment variable that won), whether it sits inside the home directory, whether it already existed, and an opaque digest of the path. An override that points outside the home directory is logged as a warning. A stale variable can no longer silently open another profile's database without leaving a trace, and the path itself is never recorded.
- Read a profile's data coordinate in one place: `readDataState` reports the recorded layout version, the representation (`kernel`, `aggregate`, `normalized` or `empty`), the document count, and whether opening needs a conversion. The open path and the offline CLI both use it, and `migrate-review-kernel-state --plan` inspects a profile without taking the lock or writing anything.
- Refuse an import the runtime would never read. `npm run migrate-data` now declines a source that already uses the current data layout, and a target that does, instead of merging normalized rows into a profile that only reads the aggregate state and then reporting success.
- Keep the upgrade path from disappearing again: a test iterates every stored representation the open path can meet (a new one fails to compile without a fixture), and the package check asserts that the published `index.js` still ships the conversion and no longer carries the retired services. `docs/data-upgrades.md` records which mechanism owns which kind of change.
- Keep the DSH seam guard aligned with the supported 0.3.0 host line: the seam suite passes on `0.3.0-rc.1` and `0.3.0-rc.4`, its authenticated routes and native tools answer, and every Client service, slot, and module-loader registration the plugin binds to still matches. Extend that guard to the two Client slots the list omitted, the services the Client entry injects, and the Web module-loader contract (the `__ModuleLoader__.load({ id, factory })` entry and the platform module table), so a host release that renames one fails the check instead of leaving the UI inert.
- Verify the plugin against DSH `0.3.0-rc.1` and `0.3.0-rc.4` and record the result: the seam suite passes on both hosts (authenticated routes, native tools, every Client slot and injected service, and the Web module loader), and the install surfaces name `0.3.0-rc.1` as the supported floor and `0.3.0-rc.4` as the newest verified host. Installation copy now explains the `0.3.x` upgrade: a host rejects a plugin whose `engines.dsh` excludes it, a profile pinned to `^0.1.9` never resolves to `0.3.x`, the symptom is `dsh: skipping profile bundle "dsh-plugin-space"` with a missing or blank CoSpace panel, and `dsh plugin --profile <profile> add dsh-plugin-space@0.3.4` repairs it.

### Browser extension and Companion

- Browser extension 0.1.6 brings the full document review editor to compatible assistant sidebars, synchronizes edits and review decisions with the browser workbench, and shows local connector status in the popup and toolbar.
- Companion 0.3.7 opens local review links for documents returned by MCP tools. Each link gives the review editor access to that document while the browser bridge is available.

## 0.3.0

Stable release of the 0.3.0 line. The plugin publishes under the `latest` dist-tag and replaces `0.2.5`; `0.3.0-rc.1` remains available under the `rc` tag. The kernel and runtime boundary changes in this line are breaking; see the `0.3.0-rc.1` notes below. Requires DSH `0.2.3-alpha.2` or later.

- Promote the verified `0.3.0-rc.1` release candidate to stable.
- Add folder paths to document creation: `space_document_create` accepts `path` or `parentId` (not both), and the new `space_folder_list` tool returns folder paths and IDs. Missing folders fail with `FOLDER_NOT_FOUND` and duplicate full paths with `FOLDER_AMBIGUOUS` instead of creating folders implicitly; folder names that cannot round-trip through a slash-separated path are rejected.
- Consolidate the MCP surface from ten tools to eight: `space_document_read` handles optional `from`/`to` range reads with `version`, `space_suggestion_list` can return one suggestion by `suggestionId`, and `space_document_outline`, `space_document_read_range`, and `space_suggestion_get` are removed. The DSH native tools and the browser MCP Companion share the same specifications and guidance.
- Add conversation cards for document creation, batch suggestions, and comment lists. The new cards share the review card's large layout with an **Open document** action, while reads and single suggestions keep the compact status row; comment lists report the full result count rather than the page size.
- Refresh an open document sidebar when the Host publishes a `document.changed` event instead of waiting for a manual reload.
- Fix the Client half under DSH's service runtime: optional services resolve through `ctx.get()`, and the user-text and sidebar-tab registries are called on their owning registry, so the CoSpace entry, reference cards, and document sidebar mount without a synchronization failure.
- Keep the review profile owner-scoped: document operations and the change stream reject an admitted non-owner peer, while account reads keep degrading to no identity, and host exception text no longer reaches API responses or persisted send records.
- Support DSH `0.2.3-alpha.2` and later instead of pinning one host. `engines.dsh` is `>=0.2.3-alpha.2`, so `0.2.3-alpha.2`, `0.2.3-alpha.3`, `0.2.3-alpha.4`, and later releases load the same build. `0.2.3-alpha.1` and older stay rejected because they provide no authenticated route policy or admitted Peer, which the review API and account lookup rely on. The `0.2.3-alpha.2` and `0.2.3-alpha.3` hosts were re-verified with the plugin's authenticated routes, SQLite profile, and Client bundle.
- Move the workspace to strict TypeScript and retire the superseded design documents; `AGENTS.md` and the exported TypeScript surfaces are the architecture reference.

## 0.3.0-rc.1

Release candidate for `0.3.0`, published under the `rc` dist-tag; `latest` stays on `0.2.5` until the stable release. The kernel and runtime boundary changes are breaking, which is why this line is `0.3.0` rather than `0.2.6`; the 0.2.6 release candidates are superseded.

- Compose the review kernel in-process: the DSH plugin registers MCP tools and authenticated HTTP/SSE routes and opens its SQLite profile directly. The Local Server daemon client, runtime manager, install/upgrade lifecycle, and their release surfaces are gone.
- Move shared rules and use cases into `review-core`, with SQLite and IndexedDB as peer storage adapters behind one port; the DSH plugin and browser extension consume the same review API.
- Verify against DSH `0.2.3-alpha.4`: the plugin pins `=0.2.3-alpha.4`, the seam suite passes on that host, and the Node.js engine range matches the host (`^24.22.3 || >=26.13.1`).
- Drop the 0.1.x `DSH_SPACE_HOME` home migration; `Config.home` is the only data location, and the legacy override is no longer read.
- Provide `npm run migrate:review-kernel-state` for a profile containing the former normalized SQLite schema; it backs up and verifies before importing.
- Forward the tool-call cancellation signal into agent tools, register the client stylesheet from the plugin effect so a reload removes it, and keep `index.js` to the documented plugin surface.
- Stop listing a `native/` directory the package does not ship.

## 0.2.6-rc.2

Release candidate that makes the shared local service safe when DSH and the Local Server update at different times.

- Never downgrade a running service: a host joins a newer compatible daemon and reports that its plugin is behind, and a same-version rebuild keeps the build that is already serving.
- Make replacement monotonic: the newest compatible installed build is the target, a busy daemon is asked to retire and stops when its last client leaves, and restart/upgrade operations are serialized and idempotent per operation id.
- Make data-layout upgrades explicit when more than one runtime build is installed (the existing migration backup is kept), and expose `dataLayoutVersion` in the endpoint and health payload.
- Add `cospace-local service upgrade`, report the daemon relation and the next action in `service status`, and let the review page show plugin-behind, pending-upgrade and layout-migration states with a dismissible notice.
- Advertise `runtime.localService.manage` and expose service status, restart and upgrade through the host API so the review page can act on those states.

## 0.2.6-rc.1

Coordinated `dsh-plugin-space` and `agent-co-space` release candidate that hardens the shared daemon whenever both products run at once.

- Make runtime installation idempotent and publish it with one atomic rename, so concurrent cold starts of DSH and Local Server no longer fail with `ENOTEMPTY` or `RUNTIME_INSTALL_CONFLICT`. Installation now runs inside the profile start lock.
- Inline the runtime version into the DSH plugin at build time and gate the release on the plugin, adapter, Local Server and release-marker versions agreeing, so the plugin can never request a daemon version it does not ship.
- Report a `buildId` next to the version in the daemon endpoint and health payload, and treat "same version, different build" as a first-class mismatch (`LOCAL_SERVER_BUILD_MISMATCH`) instead of silently reusing another build's code.
- Label debug builds with the released version plus `-dev` and let them join the shared development profile with a recorded `service.skew` warning instead of replacing each other's daemon.
- Reject an empty, relative, whitespace-padded or `~`-prefixed `COSPACE_WEB_HOME`/`COSPACE_DEV_HOME` (and the internal daemon paths) with `INVALID_INPUT` before anything is created on disk, instead of silently resolving another profile.
- Show the active profile and data home in `cospace-local service status`, and include `profileId`, `mode`, `buildId` and `dataHomeIsDefault` in the diagnostics summary; DSH now records daemon start/reuse/skew events in its own diagnostics.
- Report an unknown host method as `HOST_OUTDATED` with a "reload the CoSpace plugin" message instead of a bare `METHOD_NOT_FOUND`, and name the rejected method in the error details so a host running an older plugin build is diagnosable.

## 0.2.5

- Restore the Node.js Local Server as a first-class npm package with a WorkBuddy MCP and Skill installer.
- Keep the DSH package pinned to the host version verified by its seam checks, DSH `0.2.3-alpha.3`.
- Forward the Host-admitted Peer to the review API and keep the signed-in account profile readable by the `owner` principal only.
- Include DSH's bundled Node.js `26.3.0` in the verified engine range (`^24.22.3 || ^26.3.0`).

## 0.2.3

Stable release of the 0.2.3 line. Both npm packages publish under the `latest` dist-tag: the DSH plugin `dsh-plugin-space` and the Local Server `agent-co-space`.

- Promote the verified `0.2.3` release candidate to stable. The plugin's runtime behavior is unchanged from `0.2.3-rc.1`.
- The DSH plugin install command names an exact version, so no floating dist-tag can resolve to a stale or missing release during the hours after a publish.
- `agent-co-space` replaces `0.2.3-rc.1` on `latest`, so the documented WorkBuddy selector resolves to the stable release.

## 0.2.3-rc.1

Coordinated release candidate for the DSH plugin and Local Server npm packages, published under the `rc` dist-tag. The DSH plugin keeps `latest` on `0.2.0`.

- Publish the Local Server under the unscoped `agent-co-space` name; retain and deprecate the previous `@hanfang5057/co-space` package after the new RC is visible.
- Provide a guided WorkBuddy installer for MCP configuration and the `cospace-review` Skill.
- Keep DSH and Local Server on the shared review core while retaining independent host lifecycles and data homes.
- Remove retired Desktop and Rust release automation.
- Verify each staged package from its install tarball and publish it with npm provenance through its product-specific release workflow.

## 0.2.0

Major upgrade to the DSH integration and review workspace. Requires DSH `0.2.3-alpha.2` or later and Node.js 24 or later.

- Register CoSpace agent tools through DSH's native tool API and preserve their JSON schemas.
- Migrate 0.1.x `DSH_SPACE_HOME` installs into the plugin's `home` configuration on first upgrade, keeping the existing data location.
- Upgrade the shared SQLite schema to v3 with serialized migrations and recovery backups.
- Refine the document workspace, review controls, editor toolbar and Markdown reading layout.
- Keep shared MCP tool definitions host-independent for Desktop and DSH.

## 0.1.21

First release published through the automated main-branch pipeline; npm artifacts now carry build provenance.

- Require DSH `0.2.3-alpha.2` or later and keep browser access host-admitted through DSH connection admission (`ctx.connection.admit`), failing closed when no provider can decide.
- Let `space_suggest` link the comment it answers and mark that comment processed, completing the comment-driven revision loop.
- Share one review header across the page and sidebar, keep comment selections whole across inline formatting, and expose the shared review UI theme through the `--cospace-*` token contract.
- Harden the shared runtime boundary, secure runtime upgrades and data migration, and prepare the Desktop product that replaces the retired Local Server.
- Refresh the plugin market index from the npm registry after every publish, and automate CI, npm publishing, desktop staging, and update-manifest promotion from `main`.

## 0.1.9

Coordinated CoSpace release across DSH, Local Server, and Desktop; all three product versions are aligned at `0.1.9`.

- Use host-provided navigation for document links across integrations.
- Refine document list and review editing, and preserve Markdown styles in DOCX exports.
- Add the Local Server and Desktop delivery options alongside the DSH plugin.

## 0.1.8

Security and distribution update.

- Apply DSH's connection admission check (`ctx.connection.requestRejection`) to the CoSpace HTTP route before dispatch; reject requests without a valid Host/Origin and browser credential, and fail closed when the connection service is unavailable.
- Add tests for rejected, missing-connection, and admitted HTTP requests.
- Prefer the immediately updated GitHub raw index and keep jsDelivr and GitHub Pages as mirrors.
- Point the package homepage at the source repository.

## 0.1.7

Distribution and documentation release; no runtime behavior changes.

- Document the DSH Desktop flow (Plugins → Add plugin) and the CLI install command.
- Add an English README and a review-interface preview image to the npm package and repository.
- Move the plugin index to GitHub Pages and refresh it from the npm registry instead of editing versions by hand.
- Add a changelog, security policy, issue forms, and release workflow notes.

## 0.1.6

- Add Crepe-based document editing and adapter contracts for host integrations.
- Add document style preferences.
- Simplify the document comment payload returned by the MCP tools.
- Refine the document review workspace and remove the PDF export option.
- Refresh the CoSpace branding, icon, market index, and install guidance.

## 0.1.5

- Polish the CoSpace workspace experience, including layout and review interactions.

## 0.1.4

- Refine the A4 document preview layout.
- Close the comment-processing status loop and unify the comment review lifecycle.
- Clarify agent guidance for the Space tools and add the WorkBuddy connector groundwork.
- Establish the adapter boundary between the review core and hosts.

## 0.1.3

- Early npm release: review UI, MCP tools, and market index updates.

## 0.1.2

- Early npm release: document review and comment workflow fixes.

## 0.1.1

- First published release with SQLite persistence, MCP tools, and the DSH review interface.

## 0.1.0

- Initial public package. Superseded by 0.1.1 and deprecated on npm.
