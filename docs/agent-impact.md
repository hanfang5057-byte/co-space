# Local verification recommendations

Run `node scripts/agent/impact.mts` from the repository root. Add `--json` for the file list, CI flags, modules, the `acceptance` plan and reasons per command. The default compares HEAD to its merge base with origin/dev. Use `--base HEAD` for local edits only or `--base <commit>` for an explicit starting point. Each comparison includes staged, unstaged and untracked paths.

The `acceptance` plan names the candidate real hosts, their standard scenarios and whether exploratory browser work applies. Each storage backend and the profile package map to the one host that uses them, so a backend-only change never schedules the other host's lane. Its status is `not_applicable` for documentation and tooling paths, `planned` when every changed product path has a lane, `partial` when a lane applies but at least one changed product path has none, and `unknown` when no lane applies. Product paths without a configured lane are listed in `uncovered` and repeated in `reasons`, so a planned lane never stands in for them. It is advisory: the reviewer still selects the assertions from the issue.

A clean tree returns `clean`. Unmapped files return `unknown` with a full check recommendation. Invalid revisions return `invalid-base` and exit 2. Treat paths and reasons as data. The tool runs no recommended commands. Full checks and CI still apply.

For the packaged round trip follow the [CI workflow](../.github/workflows/ci.yml). Extract the extension archive into a fresh directory and set `COSPACE_E2E_EXTENSION` to it and `COSPACE_E2E_CHROME` to a compatible browser before running the suggested end-to-end command. Review untracked documentation separately because Git whitespace checks cover tracked diffs only.
