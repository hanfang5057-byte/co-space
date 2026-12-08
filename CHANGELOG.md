# Changelog

Changes to the DSH plugin `dsh-plugin-space` and coordinated CoSpace product releases are recorded here. DSH package versions follow Semantic Versioning.

## Unreleased

- Add folder paths to document creation: `space_document_create` accepts `path` or `parentId`, and the new `space_folder_list` tool exposes existing folder paths. Missing or ambiguous paths fail explicitly instead of creating folders implicitly.
- Consolidate the MCP surface and add folder discovery. `space_document_read` now handles optional `from`/`to` range reads with `version`, `space_suggestion_list` can return one suggestion by `suggestionId`, and `space_folder_list` exposes folder paths; `space_document_outline`, `space_document_read_range`, and `space_suggestion_get` are removed. The DSH native tools and the browser MCP Companion share the same specifications.
- Add conversation cards for document creation, batch suggestions, and comment lists. The new cards share the review card's large layout with an **Open document** action, while reads and single suggestions keep the compact status row.
- Support DSH `0.2.3-alpha.2` and later instead of pinning one host. `engines.dsh` becomes `>=0.2.3-alpha.2`, so `0.2.3-alpha.2`, `0.2.3-alpha.3`, `0.2.3-alpha.4`, and later releases load the same build; runtime code is unchanged. `0.2.3-alpha.1` and older stay rejected because they provide no authenticated route policy or admitted Peer, which the review API and account lookup rely on. The `0.2.3-alpha.2` and `0.2.3-alpha.3` hosts were re-verified with the plugin's authenticated routes, SQLite profile, and Client bundle.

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
