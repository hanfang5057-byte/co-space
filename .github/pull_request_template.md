## Summary

Describe the user-visible behavior and why it is needed.

## Linked issue

Closes #<!-- issue number; use a standalone closing line for batch PRs -->

## Scope and risk

- What this PR changes:
- What it intentionally does not change:
- Risk: low / normal / high
- Rollback:

## Verification

List the exact commands and results. Do not paste credentials or private document text.

- [ ] `npm run check`
- [ ] `npm run build:dsh` when DSH output changes
- [ ] Item-specific tests:

## Falsification

Prove the cited test can catch the regression, not just pass. Required when this PR changes user-visible behavior, failure paths, installation, storage or a release surface; otherwise write `not applicable` and why.

- Deliberate break (the line changed or a patch file path):
- While broken: command and exit code (must be non-zero):
- After restoring: command and exit code (must be 0):

## Host verification

State which DSH version and host (Desktop / Web) you verified. List anything that was not verified end to end.

## Protected paths

- [ ] I checked the changed files against [CODEOWNERS](./CODEOWNERS) and the [PR Guard](../scripts/agent/pr-guard.mts).
- [ ] For protected or `risk:high` changes, the `Check human approval` gate passed for the current head.

## Screenshots

Include a before/after screenshot for visual changes when available.
