# Local verification recommendations

Run `node scripts/agent/impact.mts` from the repository root. Add `--json` for the file list, CI flags, modules and reasons per command. The default compares HEAD to its merge base with origin/dev. Use `--base HEAD` for local edits only or `--base <commit>` for an explicit starting point. Each comparison includes staged, unstaged and untracked paths.

A clean tree returns `clean`. Unmapped files return `unknown` with a full check recommendation. Invalid revisions return `invalid-base` and exit 2. Treat paths and reasons as data. The tool runs no recommended commands. Full checks and CI still apply.

For the packaged round trip follow the [CI workflow](../.github/workflows/ci.yml). Extract the extension archive into a fresh directory and set `COSPACE_E2E_EXTENSION` to it and `COSPACE_E2E_CHROME` to a compatible browser before running the suggested end-to-end command. Review untracked documentation separately because Git whitespace checks cover tracked diffs only.
