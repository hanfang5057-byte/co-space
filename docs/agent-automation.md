# Manual issue batches

For the opt-in GitHub-native delivery mode, follow [the delivery runbook](pr-delivery-design.md) before using queue commands. The serial delivery instructions below apply when COSPACE_DELIVERY is unset.

Two independent sessions share GitHub issues and PRs. Run the [intake skill](../.agents/skills/cospace-issue/SKILL.md) to file issues. Start the [batch skill](../.agents/skills/cospace-batch/SKILL.md) in a separate session only when requested. The agent drives the loop using its existing tools. No daemon, polling schedule, additional model API key or GitHub App private key is required. Disable any old external auto-merge prompt before switching. Keep release credentials in Actions.

Use one coordinator at a time per repository. Use the existing gh login for the intended repository. Check `npm run check:agent-labels` and provision missing labels once with `node scripts/agent/labels.mts --apply --missing-only`. No token belongs in a prompt or worktree.

```mermaid
stateDiagram-v2
  [*] --> Ready: Intake
  Ready --> Working: Manual batch starts
  Working --> Review: Push and submit
  Review --> Working: CI failure, conflict or findings
  Review --> Queued: Verified head
  Queued --> Syncing: Head is behind dev
  Syncing --> Review: Synced and resubmitted
  Queued --> Awaiting: Head needs approval
  Awaiting --> MergeReady: Approval not required
  Queued --> MergeReady: Head needs no approval
  MergeReady --> Review: Head changes
  Awaiting --> Pending: Approved head merged
  MergeReady --> Pending: Human squash merge
  Pending --> [*]: Successful promotion
  Working --> Deferred: Blocker or retry limit
  Review --> Deferred: Blocker or retry limit
  Deferred --> Working: Eligible in a later batch
```

Only one delivery head exists per target branch. `agent:queued` means review is
done and the pull request is waiting. The head alone may become
`agent:syncing`, `agent:awaiting-approval` or `agent:merge-ready`; a queued pull
request never requests a human approval. The head is chosen from eligible
queued pull requests by dependency (unmet dependencies wait), priority and then
the stable pull number. The choice and its reason are recorded as a pull
request comment for each head stage.

For an independent review before human merge, invoke [cospace-pr-acceptance](../.agents/skills/cospace-pr-acceptance/SKILL.md). It defaults to the merge-ready queue targeting dev and also accepts explicit PR numbers. GitHub remains read-only: the skill never posts, labels, approves, merges or pushes. It may run controlled local acceptance in disposable directories and must clean up.

Run `node scripts/agent/impact.mts --json` at the pinned head to get an `acceptance` plan of candidate host lanes, standard scenarios and whether exploratory browser work applies. `npm run -s acceptance -- catalog` lists the canonical browser scenarios, exploratory page operations and the DSH lane. Documentation-only changes and changes with no real-host path may be marked not applicable; product paths that have no configured lane are flagged for manual verification, including when another lane applies to the same change (`partial`). For a bug fix, replay the relevant behavior on the baseline and the PR with separate run IDs.

The skill may use at most three independent workers when the host supports subagents. Workers sharing a browser profile, native-host registration, shared desktop or DSH host are serialized; without parallel capability the coordinator runs the queue serially. A failed or blocked PR does not stop the others. Every acceptance result is pinned to its PR and head SHA. A changed head, missing required host or missing environment blocks a merge recommendation until the evidence is rerun or recorded as uncovered. The coordinator aggregates results by PR and SHA, compares cross-PR conflicts and order, reports cleanup, and returns only an advisory human recommendation.

## Worker loop

Use `node scripts/agent/batch.mts` from the trusted checkout for all commands below. Tokens I, P, SHA and R denote the issue number, PR number, exact remote head and number of repairs already attempted for this item in this batch. Start R at 0. The CLI returns JSON. It never invokes a model or merges.

1. Fetch origin and run `plan LIMIT --record SLOTS` once after acquiring the lease (limit 1–50). Existing PRs precede new tasks, then priority and issue number. A dependency line `Blocked by #123` waits for release:pending or completed closure. Assigned issues, trackers, ambiguous PRs and manual holds stay out. Recheck live state before each operation. Do not overlap batches.
2. For claim or resume run `claim I --report ID`. Inspect the issue, related PRs and git worktree list. Recover the existing worktree or branch after interruption, preserving edits. For new work use `git worktree add -b codex/issue-I PATH origin/dev` under the host's worktree root. For an existing PR use its exact branch and verify its SHA. Never reset, force-push, or remove uncertain work. If in doubt defer. Unassigned abandoned claims become eligible after two hours of inactivity.
3. Reproduce the problem, implement the smallest complete fix, test success and failure paths and follow [local validation](#local-validation) in the issue worktree. On macOS use a realpath for TMPDIR if needed. Install dependencies with npm ci only as required. Apply the repair budget to local failures too. Commit and push only the issue branch. Open one non-draft PR to dev with `gh pr create --base dev --head codex/issue-I --body-file FILE --title TITLE` if absent. Include a standalone `Closes #I`, scope, risk, test results, protected paths and the `Falsification` record from the [pull request template](../.github/pull_request_template.md) for behavior changes: the deliberate break, a non-zero exit code while broken, and zero after restoring. Write `not applicable` with a reason for docs, refactors or dependency changes. Reuse an existing PR. Never submit a second one.
4. After the worker for this issue stops, run `submit I P SHA --report ID` for new submissions and planned reviews. Submit resets flow labels and carries risk to the PR. Resume an already waiting PR at advance. Run `advance I P SHA R --report ID`. On wait, poll again every 15 seconds for up to 10 minutes. On timeout leave review pending for the next invocation. The four technical checks must pass. The contract and human-approval checks are merge-time gates: do not wait for either before review. `advance` returns `behind` for a head that is merely behind dev; syncing is not a repair. Run `queue` to label the head `agent:syncing`, then `sync I P SHA --report ID` for a tracked waiting row. The sync merges origin/dev, pushes without force, moves the new head to review and returns `{ action, previousHead, head, base, patch, scope }`. On `conflict` record failed with reason conflict and resolve the real conflict as a repair; on `race` stop and re-evaluate, never force; on `limit` defer; on `current` run `queue` again. After `synced`, re-review by the returned scope and run `submit I P NEW_SHA` again only when resuming. Never sync a pull request that is not the head.
5. On changes-requested or conflict inspect the failing check, review threads and diff. Reserve a repair before editing as described below. Merge origin/dev into the issue branch if behind, resolve safe conflicts locally, use the reserved repair count and repeat from step 3. Never merge a PR. For deferred items stop work on this issue. For review, perform a separate critical pass in this session. Read the original issue anew, compare the complete diff to origin/dev, inspect changed tests, failure handling, data safety, unintended scope and outstanding discussions. Verify every criterion with evidence. Do not treat the implementation summary or green CI as a review. Do not resolve a human discussion on their behalf.
6. For findings run `repair I P SHA R changes --report ID` and follow step 5. At R=2 further failures defer automatically. For other blockers run `defer I P SHA` or `defer I` before a PR exists. Record the reason and condition for resuming on the issue when permitted. Continue the batch. When retrying deferred work, check that the blocker has cleared first.
7. Only on a clean review write a private JSON file with numeric issue, head (SHA), verdict ("pass"), four nonempty evidence strings named acceptance, tests, failurePaths and risks, and the recorded `base` and `patch` from `evidence I P`. Run `pass I P SHA FILE --report ID`. The CLI rechecks the head and CI, records the review, base, patch and conclusion on the PR and queues it as `agent:queued`. Run `queue --dry-run` to inspect the delivery decision, then `queue` to apply it. If this pull request is the head it becomes `agent:awaiting-approval` when approval is required, or `agent:merge-ready` when the approval gate has already cleared and no approval is required. Otherwise it stays `agent:queued` behind the current head. Run `readiness P` for the head before prompting a human: prompt a merge only on `ready: true`; otherwise report the blockers and the single next action. The contract and human-approval checks are merge-time gates. A new commit invalidates the receipt. Summarize links, checks, readiness, the queue decision and deferred work. Stop here.

## Delivery queue

Run `node scripts/agent/batch.mts queue` after a review pass and at the start of a later invocation. It reconciles the queue and returns `{ head, state, demoted, skipped }`; `queue --dry-run` makes no changes. `demoted` lists pull requests returned from the head position, `skipped` lists queued pull requests that could not be promoted in this run, and the state is `merge-ready`, `awaiting-approval`, `syncing`, `idle` or the current head state.

- A draft, `needs-human`, `do-not-merge`, `agent:blocked`, `agent:conflict`, `agent:changes-requested` or `agent:deferred` pull request is never promoted. A head that gains one of those states is returned to `agent:queued` and the next eligible pull request advances; the paused pull request keeps its blocker label and waits for repair.
- `agent:syncing` is used only when the head is behind dev. The worker runs `sync`, resubmits the pushed head and re-reviews by the returned scope; the head then returns to the queue. A true conflict goes to `agent:conflict` through repair, not to the queue.
- When a pull request is merged or closed without merging it leaves the open queue; the next `queue` invocation advances. A closed unmerged pull request is never delivered: its issue keeps its flow labels and must be deferred or reopened by a human. Worktrees and batch reports are never changed by queue reconciliation.
- Duplicate head labels are corruption, not concurrency. Reconciliation keeps the most advanced deterministic head (merge-ready, then awaiting approval, then syncing, then priority and pull number) and returns every other head to `agent:queued`. Selection is deterministic, so repeated or concurrent runs converge on one head and repeated comments are suppressed.
- New labels are additive. To roll back, stop using `agent:queued`, `agent:syncing` and `agent:awaiting-approval` and resume labeling `agent:merge-ready` after a passing review; no stored data or worktree layout changes.

## Merge readiness and merge events

`node scripts/agent/batch.mts readiness P` is the single answer to "may a human merge this now?". It queries the live pull request, its linked issue, the latest run of every check, the review threads and the current-head receipt. It returns `{ pr, head, link, ready, blockers }`; `ready` is true only for an open, non-draft, same-repository pull request targeting dev with a current valid review receipt, `MERGEABLE` and `CLEAN`, every required and contract check passing, human approval passing, no unresolved discussions and no blocking label. A missing or unknown value is a blocker, never a pass. The newest run of a check wins, so a superseded failure cannot block a head and a superseded success cannot approve one. A draft is never ready even when GitHub reports `CLEAN`; that was the failure behind the incorrect clean status. Use the label links below as shortcuts only; never prompt a merge from a label alone.

`.github/workflows/agent-batch-advance.yml` receives `pull_request.closed` on dev for a same-repository, merged head. It verifies the merge is on dev, advances the authorized delivery queue, and if the next head is behind it prepares its worktree, merges dev, pushes without force and moves it to review. It comments the next head and state on the merged pull request. It does not review, approve, merge, claim a new issue or run code from a pull-request branch: it checks out dev and runs only base-branch scripts, with git merges and pushes but no package installation or branch scripts. A human merge no longer requires a separate "done" message to advance the queue; an authorized agent session still performs the review of the prepared head.

- A closed, unmerged pull request, a fork pull request and a push to a non-dev base are never delivered and never advance the queue.
- The merged pull request gets a `cospace-advanced <merge-commit>` comment after the queue and sync finish. Repeats are no-ops, so duplicate, out-of-order or interrupted runs converge; a run interrupted before the marker is safe to repeat.
- Recover a missed or failed run with `gh workflow run agent-batch-advance.yml -f pr=P` or `node scripts/agent/batch.mts merged P` from the trusted checkout. `merged --reconcile` scans recent merged managed pull requests; use it deliberately because it can advance the queue for older merges.
- Disable automatic advancement by setting the repository variable `COSPACE_BATCH_ADVANCE` to `off` or disabling the workflow. The queue and manual `merged` command remain available.
- The workflow uses `contents: write`, `issues: write` and `pull-requests: write` only to merge the next head with dev, push that head, apply delivery labels and comment. It never receives release credentials.

## Head sync and re-review

`node scripts/agent/batch.mts sync I P SHA` merges origin/dev into the head's issue worktree and pushes only after verifying the repository, branch, registered worktree, clean status, local and remote head and dev. It never force-pushes, never resets unknown work and never touches another worktree. The command requires `agent:syncing`, which only the queue sets on the head. It re-fetches dev and rechecks the head immediately before pushing; if either moved it returns `race`, makes no push and preserves the prepared merge for the next decision. A real conflict aborts the merge, labels `agent:conflict` and returns `conflict` for repair. Two sync attempts for the same head are allowed; further attempts return `limit` and defer.

The merge result is verified as a two-parent commit of the expected head and dev. `sync` returns and records on the pull request `previousHead`, `head`, `base`, the patch fingerprint, whether the patch changed and the review scope:

- `auto` means the patch is byte-identical, dev changed only documentation or tests and no sensitive path is involved. Still record a fresh receipt for the new head; do not copy the old review text.
- `incremental` means the patch is identical but dev changed code. Re-review the affected modules and dependency impact.
- `full` means the patch changed through conflict resolution, a sensitive path is involved or the evidence is unknown. Perform the complete review again.

The fingerprint never authorizes delivery by itself. New features, behavior fixes and insufficient evidence always need a full review even when the scope says `auto`. Every new head runs all technical checks again, and its previous receipt and approval do not carry over. Sync waits and merge commits do not consume repair attempts. Run `evidence I P` before a review to read the exact `base` and `patch`, and include them in the review evidence so the receipt ties the conclusion to the reviewed revision.

## Local worktrees

After claim and `git fetch origin --prune`, run `node scripts/agent/worktree.mts ensure I` in the primary checkout. Use `~/.codex/worktrees/issue-I/<repository directory>`. Attach that checkout to the chat. Check unpublished local work before continuing. On a conflict preserve the directory and inspect the reported reason. Never reset a branch to resume.

From the primary checkout with exclusive worktree access, `plan 3 --record` automatically runs `node scripts/agent/worktree.mts sweep --apply` even with no eligible issues. When recovering without planning, run the sweep directly. This fetches origin with pruning, then checks local codex/issue-N branches. Cleanup recognizes the standard layout and registered legacy .worktrees/issue-N checkouts. GitHub deletes the remote head after merge. Local cleanup requires a matching reviewed head and a verified merge commit in origin/dev. An already removed worktree can leave a verified branch to clean up. Only ignored node_modules/ and adapters/dsh/client.js are disposable. Preserve all other edits, unknown files, locked trees and ambiguous results. Never force removal. Preview with `node scripts/agent/worktree.mts sweep` or `node scripts/agent/worktree.mts clean I`. A plan alone never cleans up.

## Human gate and release

Open the [human merge queue](https://github.com/hanfang5057-byte/co-space/pulls?q=is%3Apr+is%3Aopen+label%3Aagent%3Amerge-ready) and the [approval queue](https://github.com/hanfang5057-byte/co-space/pulls?q=is%3Apr+is%3Aopen+label%3Aagent%3Aawaiting-approval) as shortcuts, then run `readiness P` for the head you intend to merge. Prompt or perform a merge only when it reports `ready: true`; otherwise show the blockers and the exact next action (waiting checks, approval, changes, or a sync). Only a human squash-merges to dev.

The required `Check agent PR contract` validates branch, issue, current-head receipt and forbidden labels. Only the separate required `Check human approval` handles approval. A legacy `human-approved` label has no effect. Keep CODEOWNERS and App review requirements in place.

The contract check passes only for `agent:awaiting-approval` and `agent:merge-ready`. It stays red while a pull request is in review or `agent:queued`, which is expected; technical review ignores it and a queued pull request must not be merged.

An approval-required head stops at `agent:awaiting-approval`. The pending `Check human approval` is the request for the maintainer decision; the reviewed head is mergeable once that check passes, so the head is merged from the approval queue. Marking it `agent:merge-ready` instead would start a new approval run for the same head. An ordinary head uses the automatic `agent-ordinary` gate and becomes `agent:merge-ready`.

An environment approval revoked after the gate completed does not rewrite that completed check. Make a metadata edit or rerun the approval workflow for the current head and wait for the newest run; readiness uses the newest run and refuses a pending, cancelled or failed approval. Never merge on a superseded success.

The separate `Check human approval` gate uses the base SHA classifier (missing classifier requires approval). Protected paths or `risk:high` on the PR or its closing issue require the `agent-human-approval` environment. The required check itself waits for approval. Ordinary changes use the unprotected `agent-ordinary` environment without credentials, approval or deployment steps. Each push starts a new run. The job checks the open head and requires a single approved environment decision for this run by `hanfang5057-byte` (ID 230938498). No release credentials or deployment steps are used. Missing or conflicting evidence fails closed. Reopen the PR to start a fresh run if a retry has ambiguous history.

- Keep both checks required on dev. Configure the reviewer above with `prevent_self_review: false`. Verify ordinary, protected, rejected, updated-head and late risk changes on scratch PRs after policy changes.
- Risk updates: All PR label and metadata edits restart classification so the latest suite always reports the required check. Finalize labels and the review receipt before approving. Later edits may require another approval. Issue risk label changes request a rerun on each linked open dev PR head via Actions write access on the default branch. This is asynchronous. Before promotion, or if a refresh is delayed, in progress, expired or fails, do not merge on the old result. Reopen the PR and verify the new gate. Do not cut over until this path works in the repository.
- Rollback: first restore the legacy CLI and reviews input if retired. Confirm the required contract blocks unapproved protected changes on fresh runs for open PRs. Only then remove the new required check, then retire the workflows and environment.
- Personal and bot PRs: a bot PR is approved by the maintainer's account. A personal batch PR is approved by the same account that pushed it; `prevent_self_review` must stay off for that account or the gate would wait forever. An independent reviewer identity is stronger and should be used when available.
- Shared identity: an admin can bypass environment protection, and the same credential can push and approve. The gate records a human action but is not an identity boundary. CODEOWNERS, required owner reviews and separate merge permissions remain the hard enforcement. If GitHub requires an independent owner, leave the PR pending.

After merge, Actions queues the linked issue. The promotion job verifies the actual snapshot before closing eligible issues. Preview with `node scripts/agent/release-issues.mts close --dev DEV_SHA --sha MAIN_SHA --dry-run`. Trackers stay manual.

## Read-only preflight

Before claiming, run `node scripts/agent/doctor.mts`. Add `--json` for structured checks. Both formats exit nonzero for blockers. The queue probe checks eligibility without claiming or saving the batch selection. An empty queue is healthy. Use the normal plan command to choose the batch.

Add `--companion` for Rust work, `--dsh` for installed-host seam tests or `--install` for installation tests. These flags make the corresponding optional checks required. On macOS, use a canonical temporary directory for the test process, for example `TMPDIR="$(realpath "$TMPDIR")" npm run check`.

## Adaptive executor capacity

Run commands below through `node scripts/agent/batch.mts` from the trusted primary checkout. The host owns scheduling and supplies already authorized executor slots. There is no daemon. Use one slot when isolation or host authorization is uncertain.

The coordinator supplies total capacity for this batch as SLOTS or through `COSPACE_EXECUTOR_SLOTS`. Count running batch workers plus free authorized slots. Exclude the coordinator and unrelated agents. Recompute this value for each dispatch. The CLI cannot discover a host's agent budget itself. Omit both inputs for serial execution. Set `COSPACE_MAX_PARALLEL` to impose a user ceiling. When multiple values are supplied, the smallest wins. A ceiling alone cannot enable parallel work. All counts must be positive decimal integers.

For example, with four agents including one coordinator, `parallel 12 3` projects up to three concurrent workers across twelve candidates. With `COSPACE_MAX_PARALLEL=2` the same command projects at most two. LIMIT controls the fixed snapshot size (1–50). It does not grant executor capacity.

1. Inspect `parallel LIMIT [SLOTS]` before planning. Preview may reuse GitHub list responses for 10 seconds. Planning, scheduling, repairs and all remote mutations use fresh data. Preview and plan consider up to 50 eligible candidates. Preserve existing PRs within the limit and fill remaining places from compatible groups in planner order. Serial selection keeps the original order. The final snapshot never exceeds LIMIT and never refills after recording. Unknown reservations run alone. A skipped candidate keeps its position for the next group.
2. Use `coordinator begin` and retain its private output as COSPACE_COORDINATOR only in the coordinator. The exclusive file lives in the shared Git directory. This protects linked worktrees on one machine. Never coordinate the same repository from another clone or host concurrently. Run the usual recorded plan once. The report stores an optional SHA-256 digest of each issue body. For reports missing a digest follow the recovery procedure before dispatch.
3. Run `schedule ID [SLOTS]` after recording the plan and when capacity, reservations or worker state changes. It records observed resource waits. Use `dispatch ID [SLOTS]` for the same decision without writes. Skip redundant dispatch on unchanged CI polls. If working rows already meet or exceed capacity, let them finish before adding workers. Only start returned planned rows, serializing claims and report writes. Working rows reserve slots. Recheck after each claim. Skip changed or newly blocked rows and reconcile them separately. Do not start an executor for an existing review. Record waiting once implementation stops for CI. Poll without holding a development slot. Reserve each retry separately. Keep the single delivery head and all existing checks.
4. Use separate issue worktrees, temporary directories, test data and profiles. The two intake lines are JSON arrays, for example `Write-Scope: ["docs/acceptance.md"]` and `Exclusive-Resources: []`. Use the same resource ID for shared protocol consumers, generated output, installed hosts and non-isolated test fixtures. Treat incomplete declarations as unknown. Before publishing declared work run `scope I PATH ID` against the issue checkout. On failure stop before push or PR, inspect all affected files and resources, drain conflicts and reassess serially. Do not silently broaden reservations.
5. After interruption verify the former coordinator and workers have stopped before retrieving the existing private token from `git rev-parse --git-path cospace-coordinator`. Reuse the report, inspect local edits, claims, remote branches and all linked PRs including a PR created before a crash. For a cleanly released lease acquire a new lease. Run `node scripts/agent/worktree.mts sweep --apply` once on recovery without replanning. Follow the steps below before dispatch. Resume working rows directly with saved counts, never reclaim them. For an older working row with CI waiting, confirm the worker has stopped and record waiting before dispatch. If uncertain, defer. Never steal or expire a live lease. Release with `coordinator end` after finishing.


### Recovering a saved batch

1. Inspect `report ID json` and verify the issue text, scope, worktrees, PR identities and remote heads independently. Older reports may lack the original issue digest or submitted SHA. If the original intent or revision cannot be established, stop and reconcile before adopting current data.
2. Under the coordinator lease run `recover ID`. This pins missing issue digests for outstanding tasks in one local save. Existing digests never change. A migrated plan stays serial for its lifetime even when more slots are available. Recheck scope before publishing declared work.
3. A finished report can reopen only when it contains waiting rows. For each such row run `advance I P SHA R --report ID` with its saved submittedHead and repair count. For older rows without submittedHead use the independently verified original SHA. A tracked sync updates submittedHead only after confirming the new remote head. A different remote revision requires reconciliation. Never reclaim, reset retries or resubmit merely to poll CI. Finish again after recording outcomes.

## Local validation

Reproduce behavior failures first. From the issue worktree run the trusted checkout's `node /absolute/path/to/scripts/agent/impact.mts --json` against origin/dev. Review the files and run the returned checks, plus the issue acceptance cases and relevant host checks. Never evaluate output as shell input. Recompute after repairs and rerun the failing case first.

- `docs` checks Markdown whitespace and relevant documentation constraints.
- `focused` runs affected scopes, generated checks and builds. TypeScript edits still require typecheck, lint and format:check before commit.
- `full` adds `npm run check` for protected, shared core, storage, cross-component and unknown changes. Also require full validation for high risk, protocol changes or incomplete coverage. On inspection failure investigate and use full validation. A clean diff cannot prove a fix.
- Run each command once per unchanged revision. Preserve the complete GitHub CI, review and merge gates. Never skip a failing or missing selected test.

## Reporting and repairs

The coordinator serializes updates under the lease. Use `report ID json` to recover. The report is private under `~/.cospace/batch-reports/` and never authorizes a remote operation. GitHub changes and local storage cannot commit together. If saving fails, stop dispatch, reconcile the last saved snapshot with live labels, heads, receipts and workers, then restore the missing observation before continuing.

- Append `--report ID` to claim, submit, advance, repair and pass as in the worker loop. They record work, CI waiting, first CI result, review, failures and queue entry. Submit writes waiting and drops the entire reservation in one local file replacement. Run schedule immediately. Existing PR repairs start with `report ID event I start` after live dispatch and head checks. Reviews run on the coordinator without an executor. Do not use a shared test resource during review without reserving it.
- Record `report ID event I testing` before validation and `report ID event I tested` after success. After a stopped worker fails locally use `report ID event I test-failed`. A failed attempt releases its slot. For an existing PR verify its current revision label before retry.
- For a stopped, failed task run `retry ID I SLOTS SHA` with the current PR head or `-` before PR creation. Only a returned issue and incremented repair count authorize one worker attempt. Busy means wait for a reservation change without spending an attempt. Recheck scope before push. Workers may only edit and test within the original reservation and isolated profile. Keep GitHub, the lease, commits, review and delivery with the coordinator. For changed or ambiguous scope stop, drain conflicting work and reassess. At two repairs defer further failures. Sync waits do not count.
- For recovery, deferrals and verified delivery decisions use `report ID set I STATE PR SHA TESTS CI R REASON`. Use `-` for missing PR or verified review SHA. States are working, waiting, reviewing, failed, deferred, queued and ready. Tests and CI use unknown, pass or fail. CI also accepts waiting. R is absolute (0–2). Reasons are unknown, limit, access, dependency, conflict, tests, ci, review or other. Never include free text. Only the delivery head may be ready. Verify human merge or publication before advancing a ready row to merged or published with unchanged evidence.
- When every task has an outcome (including timed out CI as waiting, resumable with `recover ID`), run `report ID finish`, then verify `report ID summary` against JSON. Timing totals in milliseconds measure elapsed time between observations, including interruptions. Pending, observed resource blocking, implementation, testing, CI, review and idle are separate. Older reports have no timing until updated. Release the lease after workers stop.
