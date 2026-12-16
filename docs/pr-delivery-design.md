# GitHub delivery

Actions reads GitHub facts and maintains one ledger on the orphan branch `cospace-delivery-state`. Its Git commits have an expected parent and are pushed without force. The delivery workflow checks out trusted dev code. PR previews have read-only permissions. The state writer uses a dedicated GitHub App installed only on this repository with Contents read/write, using `DELIVERY_WRITER_APP_ID` and `DELIVERY_WRITER_PRIVATE_KEY`. Restrict state writes to that App, protect dev and main, and keep force pushes and deletion disabled. A separate job can rerun a failed Guard once for the exact PR, head and base. No job approves or merges.

## Cutover

1. Stop workers. Preserve open PRs, issues, local edits and worktrees. Use `npm run -s agent -- preview` to inspect a fresh inventory without writes. Resolve unavailable observations and ambiguous branches before adoption.
2. Validate in an isolated repository with separate credentials. Run `npm run check:scope -- tooling` and `npm run check`. Exercise two unrelated PRs and one protected PR, concurrent claims, lost heartbeats, stale evidence, CI failure, human approval and merge. Verify dev pushes, issue edits, completed checks and the scheduled scan. Record actual run URLs separately from local tests.
3. Land the integrated change through protected human review. Promote through [the release runbook](releasing.md). Verify the workflow and worker implementation on main and dev. Pause workers until adoption. Make sure the label catalog includes `agent:verify`.
4. After acceptance, a maintainer dispatches `gh workflow run agent-delivery.yml --ref dev -f action=adopt`. The first adoption checks published files, rejects active leases and partial PR reads, and builds tasks from current facts. Existing links across all open PRs reserve issues. Holds, trackers, deferred issues and pending releases remain out of development. Historical delivery labels have no authority. Repeating adoption preserves current leases. Ordinary events cannot initialize the ledger.
5. Compare `npm run -s agent -- status` against the preview. Reassess historical infrastructure issues against their original acceptance criteria before changing code. Continue independent tasks. Verify the ledger after each human merge. Preserve the release workflow and its receipts.

If the writer malfunctions, stop workers and disable the delivery workflow, retain the ledger for diagnosis, and repair or revert the integrated change through protected review. Recheck the current facts before restarting. There is no alternate scheduler.

## State and recovery

Events trigger full reconciliation, with a scheduled scan at minutes 7, 22, 37 and 52. Missing observations retain leases but cannot be selected. Inspect the Actions run for any missing command receipt. A dispatch may be cancelled while pending. Re-read state before retrying. A request ID is idempotent within the most recent 1000 receipts. Each successful claim increments the attempt and starts a 15 minute lease. Expiry allows reclamation. Heartbeats and reports require the same GitHub actor and attempt. A fresh PR revision retires old tasks. A confirmed defect survives base changes until the head changes.

All four required jobs must succeed on the matching CI run. Cancelled or interrupted runs have a bounded retry path. Investigate a failing job before declaring a defect. The eligibility summary is advisory. The current review receipt, checks, environment approval, GitHub mergeability and unresolved discussions are rechecked immediately before any human handoff.
