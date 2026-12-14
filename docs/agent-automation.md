# Manual issue batches

Two independent sessions share GitHub issues and PRs. Run the [intake skill](../.agents/skills/cospace-issue/SKILL.md) to file issues. Start the [batch skill](../.agents/skills/cospace-batch/SKILL.md) in a separate session only when requested. The agent drives the loop using its existing tools. No daemon, polling schedule, additional model API key or GitHub App private key is required. Disable any old external auto-merge prompt before switching. Keep release credentials in Actions.

Use one worker at a time per repository. Use the existing gh login for the intended repository. Check `npm run check:agent-labels` and provision missing labels once with `node scripts/agent/labels.mts --apply --missing-only`. No token belongs in a prompt or worktree.

```mermaid
stateDiagram-v2
  [*] --> Ready: Intake
  Ready --> Working: Manual batch starts
  Working --> Review: Push and submit
  Review --> Working: CI failure, conflict or findings
  Review --> MergeReady: Verified head
  MergeReady --> Review: Head changes
  MergeReady --> Pending: Human squash merge
  Pending --> [*]: Successful promotion
  Working --> Deferred: Blocker or retry limit
  Review --> Deferred: Blocker or retry limit
  Deferred --> Working: Eligible in a later batch
```

## Worker loop

Use `node scripts/agent/batch.mts` from the trusted checkout for all commands below. Tokens I, P, SHA and R denote the issue number, PR number, exact remote head and number of repairs already attempted for this item in this batch. Start R at 0. The CLI returns JSON. It never invokes a model or merges.

1. Fetch origin and run `plan 3 --record` once (limit 1–50). Existing PRs precede new tasks, then priority and issue number. A dependency line `Blocked by #123` waits for release:pending or completed closure. Assigned issues, trackers, ambiguous PRs and manual holds stay out. Recheck live state before each operation. Do not overlap batches.
2. For claim or resume run `claim I`. Inspect the issue, related PRs and git worktree list. Recover the existing worktree or branch after interruption, preserving edits. For new work use `git worktree add -b codex/issue-I PATH origin/dev` under the host's worktree root. For an existing PR use its exact branch and verify its SHA. Never reset, force-push, or remove uncertain work. If in doubt defer. Unassigned abandoned claims become eligible after two hours of inactivity.
3. Reproduce the problem, implement the smallest complete fix, test success and failure paths and run the affected checks plus `npm run check` in the issue worktree. On macOS use a realpath for TMPDIR if needed. Install dependencies with npm ci only as required. Apply the repair budget to local failures too. Commit and push only the issue branch. Open one non-draft PR to dev with `gh pr create --base dev --head codex/issue-I --body-file FILE --title TITLE` if absent. Include a standalone `Closes #I`, scope, risk, test results and protected paths. Reuse an existing PR. Never submit a second one.
4. Run `submit I P SHA` after pushing and when resuming review. This resets flow labels and carries risk to the PR. Run `advance I P SHA R`. On wait, poll again every 15 seconds for up to 10 minutes. On timeout leave review pending for the next invocation. The four technical checks must pass. The contract and human-approval checks are merge-time gates: do not wait for either before review.
5. On changes-requested or conflict inspect the failing check, review threads and diff. Merge origin/dev into the issue branch if behind, resolve safe conflicts locally, increment R, then repeat from step 3. Never merge a PR. For deferred items stop work on this issue. For review, perform a separate critical pass in this session. Read the original issue anew, compare the complete diff to origin/dev, inspect changed tests, failure handling, data safety, unintended scope and outstanding discussions. Verify every criterion with evidence. Do not treat the implementation summary or green CI as a review. Do not resolve a human discussion on their behalf.
6. For findings run `repair I P SHA R changes` and follow step 5. At R=2 further failures defer automatically. For other blockers run `defer I P SHA` or `defer I` before a PR exists. Record the reason and condition for resuming on the issue when permitted. Continue the batch. When retrying deferred work, check that the blocker has cleared first.
7. Only on a clean review write a private JSON file with numeric issue, head (SHA), verdict ("pass") and four nonempty evidence strings named acceptance, tests, failurePaths and risks. Run `pass I P SHA FILE`. The CLI rechecks the head and CI, records the review on the PR and labels it `agent:merge-ready`. Verify the resulting contract check; the human-approval gate may stay pending until the maintainer approves the current head. A new commit invalidates the receipt. Summarize links, checks and deferred work. Stop here.

## Local worktrees

After claim and `git fetch origin --prune`, run `node scripts/agent/worktree.mts ensure I` in the primary checkout. Use `~/.codex/worktrees/issue-I/<repository directory>`. Attach that checkout to the chat. Check unpublished local work before continuing. On a conflict preserve the directory and inspect the reported reason. Never reset a branch to resume.

From the primary checkout with exclusive worktree access, `plan 3 --record` automatically runs `node scripts/agent/worktree.mts sweep --apply` even with no eligible issues. When recovering without planning, run the sweep directly. This fetches origin with pruning, then checks local codex/issue-N branches. Cleanup recognizes the standard layout and registered legacy .worktrees/issue-N checkouts. GitHub deletes the remote head after merge. Local cleanup requires a matching reviewed head and a verified merge commit in origin/dev. An already removed worktree can leave a verified branch to clean up. Only ignored node_modules/ and adapters/dsh/client.js are disposable. Preserve all other edits, unknown files, locked trees and ambiguous results. Never force removal. Preview with `node scripts/agent/worktree.mts sweep` or `node scripts/agent/worktree.mts clean I`. A plan alone never cleans up.


## Human gate and release

Open the [human merge queue](https://github.com/hanfang5057-byte/co-space/pulls?q=is%3Apr+is%3Aopen+label%3Aagent%3Amerge-ready). Inspect the reviewed head and required checks. Only a human squash-merges to dev.

The technical contract validates branch, issue, current-head receipt and forbidden labels. During migration the required `Check agent PR contract` CLI **also enforces the existing approval policy**. A missing legacy `human-approved` can still turn it red. The agent must never set it. Keep CODEOWNERS and App review requirements in place.

The separate `Check human approval` gate uses the base SHA classifier (missing classifier requires approval). Protected paths or `risk:high` on the PR or its closing issue require the `agent-human-approval` environment. Ordinary changes skip the human job. Each push starts a new run. The job checks the open head and requires a single approved environment decision for this run by `hanfang5057-byte` (ID 230938498). No release credentials or deployment steps are used. Missing or conflicting evidence fails closed. Reopen the PR to start a fresh run if a retry has ambiguous history.

- Rollout: keep the existing required checks. Configure the reviewer above with `prevent_self_review: false`. Merge under the old policy and promote through the normal release process so the issue listener runs on the default branch. Verify ordinary, protected, rejected, updated-head and late risk changes on scratch PRs. Add `Check human approval` to dev required checks alongside the contract. Verify pending, failed and missing approvals block merge. Only then retire the legacy CLI condition in a separate reviewed change. Until then both policies apply.
- Risk updates: PR risk labels, body and base edits restart classification. Issue risk label changes request a rerun on each linked open dev PR head via Actions write access on the default branch. This is asynchronous. Before promotion, or if a refresh is delayed, in progress, expired or fails, do not merge on the old result. Reopen the PR and verify the new gate. Do not cut over until this path works in the repository.
- Rollback: first restore the legacy CLI and reviews input if retired. Confirm the required contract blocks unapproved protected changes on fresh runs for open PRs. Only then remove the new required check, then retire the workflows and environment.
- Personal and bot PRs: a bot PR is approved by the maintainer's account. A personal batch PR is approved by the same account that pushed it; `prevent_self_review` must stay off for that account or the gate would wait forever. An independent reviewer identity is stronger and should be used when available.
- Shared identity: an admin can bypass environment protection, and the same credential can push and approve. The gate records a human action but is not an identity boundary. CODEOWNERS, required owner reviews and separate merge permissions remain the hard enforcement. If GitHub requires an independent owner, leave the PR pending.

After merge, Actions queues the linked issue. The promotion job verifies the actual snapshot before closing eligible issues. Preview with `node scripts/agent/release-issues.mts close --dev DEV_SHA --sha MAIN_SHA --dry-run`. Trackers stay manual.

## Read-only preflight

Before claiming, run `node scripts/agent/doctor.mts`. Add `--json` for structured checks. Both formats exit nonzero for blockers. The queue probe checks eligibility without claiming or saving the batch selection. An empty queue is healthy. Use the normal plan command to choose the batch.

Add `--companion` for Rust work, `--dsh` for installed-host seam tests or `--install` for installation tests. These flags make the corresponding optional checks required. On macOS, use a canonical temporary directory for the test process, for example `TMPDIR="$(realpath "$TMPDIR")" npm run check`.
