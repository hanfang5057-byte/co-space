# Shadow PR delivery for dev

## Run and verify

Use Node 24, the root npm ci, and a disposable PostgreSQL database with a private schema and CREATE privileges. From services/pr-coordinator run the following with SHADOW_DATABASE_URL set to that database. Each integration test uses a fresh branch key.

```sh
npm ci --workspaces=false
npm test
npm run replay
```

The replay uses a rejecting fake transport. PR numbers reflect the queue incident. Hashes, clocks, risk and the dependency of 253 on 251 are synthetic. Expect eight GETs, zero writes, 251 awaiting a maintainer, 253 waiting for 251, 254 without a worker and 252 merged in simulation. The base move retires 251's candidate. Times are milliseconds from technical acceptance to simulated landing, null while waiting. Actions count recorded decisions including holds. Inspect repair tasks without findings as possible misroutes.

## Optional local observation

Run one process per repository with `node start.mts /private/config.json`. Bind only to loopback port 8255. Supply SHADOW_SECRET (32+ random characters), SHADOW_DATABASE_URL and optionally SHADOW_READ_TOKEN with read access to PRs and contents. Keep the config outside the checkout with owner-only permissions. Example shape before adding workers:

```json
{"repo":"owner/repository","policy":"trusted-v1","prs":[{"number":251,"risk":"protected","dependencies":[]}],"users":[]}
```

List dependencies too. Only a merged PR targeting dev satisfies a dependency. Trusted operators curate risk and policy outside PR branches. Explicit low risk permits simulated clearance. Use a concrete risk description for protected files, permissions, policy, releases and unknown changes. Restart with a bumped policy after changes. Each user needs a unique token of at least 32 characters, an actor and one role.

| Role | Allowed operations |
| --- | --- |
| ci | Verify head and attest four required checks |
| audit | Review head and resolve prior finding IDs |
| candidate | Verify the synthetic candidate SHA |
| repair | Claim findings and prepare a new head |
| maintainer | Approve, reject with criteria, pause or resume one candidate |
| Coordinator | Read GitHub and update shadow Postgres |
| Simulator | Exercise landing only in tests or replay |

Use Bearer authentication. GET /prs/251 exposes the reason, actor, next action, version, evidence and task phases. Every POST except /events needs a fresh UUID Idempotency-Key, reused only for a retry of the same request. POST /tasks/claim with kind and optional number. Send version and attempt to /tasks/{id}/heartbeat before 30 seconds and to /tasks/{id}/result with answer. See the result schema in kernel.mts and replay.mts for the pass payload. CI and audit can hold leases concurrently. Three infra failures block until investigation and a fresh revision. A defect includes path, line, evidence and criteria. Repair completion is observed via a new head. POST /candidates/{id}/decision with decision and rationale. Rejection requires the same finding fields. No GitHub notification is emitted. Inspect shadow_outbox for actionable candidate links and shadow_inbox for missed deliveries.

## Recovery and rollout

Signed POST /events stores delivery IDs before reading current GitHub state. Periodic reconciliation every minute also drains unprocessed IDs. Duplicate results return their original response. Each short transaction locks one repository branch row. Workers release the database lock before performing external work. The JSONB aggregate holds revisions, tasks, findings, evidence, decisions and superseded revisions. The unique event ledger and candidate outbox commit with it. This prototype trades write throughput and history size for atomic snapshots. Restrict retention to a disposable shadow run.

To stop, terminate the process and revoke observer credentials. Preserve the isolated database for investigation. Existing batch and release workflows continue independently. There is no production write switch. Before a separate rollout require trusted CI provenance, a real candidate tree builder, durable notification delivery, retention limits and an isolated repository test showing only the executor can update dev. GitHub's head SHA condition cannot lock the base. Require fresh open/non-draft state, dependency, policy, check and approval evidence under the branch slot. Read back PR and target tree on a lost response and stop on ambiguity. Keep real merges disabled until all conditions are verified.

## Existing issues

Keep #240 and #243 on the live queue while shadowing. #137 owns historical batch reports and can consume a future versioned export separately. #149, #150, #151 and #233 describe the deployed baseline. Do not change their release tracking.
