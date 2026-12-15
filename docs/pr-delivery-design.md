# GitHub-native PR delivery

## Before merging this change

The existing dev guard still requires the reviewed queue head. A draft can run the read-only **Agent delivery / preview** job and show its Actions summary before that gate passes. Locally use Node 24 from a trusted checkout:

```sh
node scripts/agent/delivery-cli.mts preview 252 253 254
npm run check:case -- test/agent-delivery.test.ts
npm run check:scope -- tooling
npm run check
```

Omit numbers to discover all open same-repository codex/issue-N branches against dev. Local reads use issue-gh. The PR job uses a read-only token with checkout credentials disabled. Preview computes proposed tasks with an empty ledger. It never claims work or reports a live worker. Tests race two writers against a temporary bare repository. They do not change origin.

## Delivery contract

The writer always runs trusted dev code. A pull request event, completed CI or approval run, dev push or scheduled scan triggers a fresh read. Event payloads cannot supply an approval, change a revision or clear a failure. The observer checks the linked issue, affected paths including rename sources, dependency evidence, actual dev SHA, head, GitHub merge candidate, CI workflow run and latest attempt, review receipt and approval. It rejects incomplete lists or changed heads. A dependency requires a merged dev PR closing the issue. Waiting PRs hold no merge or worker lock.

A candidate here is GitHub's temporary merge commit. CI evidence is matched by workflow, PR, head and base pair. GitHub's check API does not independently attest the landed tree. Only a human squash-merges. Immediately before each merge run the existing batch readiness command. Wait for the next dev reconciliation before considering another merge. The service has no merge command.

| Observation                               | Next actor and evidence                                                                                              |
| ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Head behind dev                           | Sync worker updates only its leased branch, then the new head starts another review                                  |
| Missing receipt for this head and base    | Audit worker publishes evidence through batch pass                                                                   |
| Missing CI or infrastructure interruption | Retry worker examines the linked run, requests a rerun when appropriate and reports repeated infrastructure failures |
| Failed technical job                      | Investigator classifies the failure before opening repair work                                                       |
| Conflict or documented defect             | Developer fixes the finding on a new head                                                                            |
| Approval required                         | Maintainer uses the existing protected environment                                                                   |
| Eligible                                  | Maintainer rechecks readiness including discussions, Checks and mergeability                                         |

A queue red cross alone creates no repair. Each required technical job must explicitly succeed. Protected paths override normal risk. Missing risk never clears admission. Holds and unresolved dependencies stop work only on the affected PR. Git history preserves superseded evidence.

## Rollout

1. Land through the current queue and protected review. Keep the repository variable COSPACE_DELIVERY unset until the workflow is on the default branch (main) through normal promotion. Scheduled, workflow-run and manual triggers rely on that branch.
2. In an isolated repository, install a dedicated GitHub App only on that repository with Contents read/write. Add it to the state-branch ruleset bypass list as **Always allow**, and store its app ID and private key as `DELIVERY_WRITER_APP_ID` and `DELIVERY_WRITER_PRIVATE_KEY` repository secrets. The reconcile job uses that App token only for Git pushes; its `GITHUB_TOKEN` remains read-only for GitHub API calls. Since the bypass applies to all rules, the job serializes every writer and is the only credential allowed to update the state branch. Protect dev, main and the state branch from other updates, force pushes and deletion. Do not supply production secrets or execute PR code in the writer. Check that dispatch identities can run the workflow.
3. Stop legacy queue workers. Set COSPACE_DELIVERY=native in repository variables and trusted worker shells together. Dispatch Agent delivery on dev with action reconcile. Inspect the summary and the orphan cospace-delivery-state branch. The previous merge hook is disabled in this mode. Re-run the contract on the current revision after changing modes. Old queue labels carry no admission authority. Keep agent:batch for identity, agent:review during the existing audit handoff, and Issue, risk and release labels.
4. Pilot the three open PRs separately. If approval or checks are missing, wait for fresh evidence. A maintainer must approve protected work and merge each eligible PR. Compare the new dev revision after every merge. Never enable auto-merge.

## Worker protocol

Read delivery.json on cospace-delivery-state. Summary rows list the PR, reason, actor, evidence and tasks. Unavailable observations keep their leases and cannot be claimed until refreshed. Dispatch Agent delivery on dev using the authenticated worker identity. For example with the authorized App wrapper:

```sh
issue-gh workflow run agent-delivery.yml --ref dev -f action=claim -f task="$TASK" -f attempt="$ATTEMPT"
```

Wait for the write to succeed and read back owner and incremented attempt before starting. Use heartbeat before the 15 minute lease expires. Set COSPACE_TASK, COSPACE_WORKER and COSPACE_ATTEMPT from the claimed record for batch sync. Use release to give up work. Send complete, defect or infrastructure with the same task and current attempt plus evidence pointing at a GitHub issue, PR or Actions run. Record file, line, blocking finding and acceptance criteria at the evidence link. Only audit or investigation can file a defect. Three infrastructure reports block the task for operator investigation. A successful worker report cannot replace a receipt or successful Checks. A new revision retires old leases. A stale result after a successful push is expected.

The ledger uses an orphan commit with an expected parent and ordinary fast-forward push. On concurrent rejection re-read before retrying. A repeat of the same workflow run is deduplicated within the latest 1000 commands. Scheduled scans repair missed events. Inspect failed runs and the unavailable list before retrying. To roll back stop workers, unset the variable in both places, wait for in-flight writers to finish, and run the legacy queue dry run before resuming. Preserve the state branch for investigation.
