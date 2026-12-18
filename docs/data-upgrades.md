# Data upgrades

How a stored review profile moves from one format to the next, and where each
kind of change belongs. Read this before changing what is written to
`review.sqlite`.

## Three questions, three mechanisms

They look alike but answer different questions; keeping them separate is
deliberate.

| Question                                                                                      | Mechanism                 | Runs                                           | Entry point                                                                            |
| --------------------------------------------------------------------------------------------- | ------------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------- |
| The rows changed shape (added a column, a table, a key)                                       | Schema migration          | Automatically, on open of the normalized store | [SQLite schema migration](../packages/storage-sqlite/src/migrations/index.ts)          |
| The data is organized differently (normalized tables or aggregate state → per-record storage) | Representation conversion | Automatically, on open                         | [SQLite representation conversion](../packages/storage-sqlite/src/kernel-migration.ts) |
| The data lives somewhere else (another home or another product)                               | Relocation / import       | Only when a person asks                        | [Offline data import](../scripts/migrate-data.mts)                                     |

The rule that decides between "automatic" and "manual":

> If not performing the change means the user cannot open their own data, it
> must happen at open. If it needs a person to choose a source or a target, it
> must not.

## Coordinate

`readDataState(databasePath)` reports both axes in one reading, and is what the
writer, the reader and the CLI all use:

```json
{ "layout": 5, "representation": "normalized", "documents": 3, "needsConversion": true }
```

The two axes are independent: a profile can carry the current normalized
`layout` and still require a representation conversion. `kernel` identifies
the current per-record storage, and `aggregate` identifies the previous kernel
snapshot.

`npm run migrate:review-kernel-state -- --home <absolute path> --plan` prints the
coordinate without taking the profile lock and without writing anything.

## Invariants

1. **Convert on open.** Refusing a profile because it predates the current
   format is only acceptable when the conversion itself failed.
2. **Back up first.** Copy with `VACUUM INTO`, verify `integrity_check` and the
   row counts, keep the copy beside the database.
3. **Only add.** The conversion installs version 2 of the kernel storage
   layout, with separate rows for documents, directory nodes, and instructions.
   It preserves the operation ledger when converting an aggregate profile
   and leaves historical source rows readable.
4. **Fail closed.** Validate before the first write. A failure leaves the
   profile untouched and repeats the same error next time.
5. **Idempotent.** Re-running is a no-op; a second open must not create a second
   backup.
6. **Import only into layouts the import can update.** Normalized row imports
   require a normalized or empty target.
7. **An offline recovery path, if offered, must exist in the shipped package.**
   A command that only works in this repository is not a recovery path.

## Adding a format change

1. Bump the version on the axis that changed (`DATA_LAYOUT_VERSION` for rows,
   the version in `review_kernel_layout` for the kernel storage organization).
2. Put the conversion in `storage-sqlite`. It runs where the data lives, so it
   must not depend on adapters, hosts or the retired services.
3. Keep it additive and retry-safe, with a verified backup.
4. Add a fixture for every stored representation the open path can meet. The
   `Record<DataRepresentation, …>` in `test/kernel-state-autoupgrade.test.ts`
   fails to compile until a new representation has one.
5. Note it in `CHANGELOG.md` and, if the user can observe it, in the package
   README.

## What CI enforces

- `npm run check` includes the [upgrade regression tests](../test/kernel-state-autoupgrade.test.ts)
  for each supported representation, backup retention, and rollback.
- `npm run verify:dsh-package` — the packaged `index.js` still contains the
  conversion and no longer contains the retired review services.
- `npm run verify:architecture` — adapters and apps do not reach into storage
  internals instead of using the kernel.

## Decisions

**The coordinate comes from the stored layout.** `readDataState` reads
`cospace_data_layout` for the historic normalized schema and inspects the
kernel layout tables for the active format. The format version and newly
installed records commit together. If a query needs to be cheaper, cache it in
memory for the life of a connection.

**Convert directly from the source format.** For earlier normalized schemas,
the converter first normalizes a disposable copy of the verified backup.
Both supported source formats then write the same per-record layout. Single
document edits use the document's primary key and save its replay result in
the same transaction.

## Browser profile backup

`IndexedDbReviewStorage` exports every store verbatim, including rows the
current rules cannot parse: a backup is the user's last copy, so a read-time
filter must never shrink it. Three consequences:

- **Restore keeps unreadable rows** and reports `preserved`. Structural damage
  (a folder cycle, a missing parent folder, a document pointing at a missing
  folder) still rejects the file, because it cannot be repaired row by row.
- **Directory writes fail closed while such a row exists.** Directory rules
  need a complete view, including all children of a folder. The transaction
  aborts with `UNSUPPORTED_SCHEMA` and reports row counts only.
- **Repair is explicit.** The backup dialog offers "Remove unreadable records"
  only after a successful export in the same session; it deletes just those rows
  and bumps the tree revision. Nothing prunes them automatically.

Single-file export estimates the archive size before serialization. A larger
profile can be exported as ordered UTF-8 parts with a manifest recording sizes
and digests. Restore joins the parts and validates the resulting archive before
writing it in one transaction. See the [backup regression tests](../test/profile-backup.test.ts)
and the [file round-trip test](../test/browser-offline-access.test.ts).

## Domain data normalization

Phase 3 did not change either stored container layout, so there is no schema or
representation version bump and no destructive rewrite on open. The
[shared domain decoder](../packages/review-core/src/domain-decoder.ts) accepts
the historical comment aliases (`text`, flat anchor fields, snake_case context,
top-level suggestion IDs and `requestId`) at read time and returns the
canonical Review Kernel model. SQLite's packed JSON and IndexedDB's
`body`/`content` document envelope are translated first; all nested review
data then passes through that one decoder. A later successful write persists
the canonical form.

- Conflicting aliases (for example different `body` and `text`) fail with
  `UNSUPPORTED_SCHEMA`; no precedence rule is applied.
- An old `requestId` with no send state becomes an explicit `unknown` send so
  a possibly delivered message is never offered for silent re-sending.
- A row that cannot be decoded is never skipped by `listDocuments` or treated
  as an absent document. Backups still preserve it verbatim and the explicit
  repair flow remains the way to discard it.
- A send's `commentIds`/`comments` are an immutable historical snapshot. After
  a completed send, deleting one of the recipient comments is legal and the
  surviving snapshot keeps its original recipient list. That list is not a
  live foreign key.
- Delivery and Agent processing are independent. A comment processed after a
  `failed` or `unknown` delivery keeps that delivery result; the comment
  lifecycle becomes `processed` without overwriting `send.status`. A replay of
  `finishSend` is idempotent for the lifecycle and does not downgrade a
  processed comment back to its delivery state.
- Before SQLite or IndexedDB commits a current transaction result, it finishes
  revision, treeRevision and placement updates, then the shared strict
  validator parses the final objects in canonical mode. That mode shares the
  field/type parser and invariants with historical reads but does not accept
  historical aliases, default missing required fields, infer empty contexts,
  or coerce empty parent IDs. An invalid mutation or overflowing revision
  aborts the whole transaction before data, operation replay record, or
  change event is written; no domain field changes after validation.
- Historical decoding still derives a comment's context window from its
  anchor only when both context fields are absent. An explicitly stored empty
  string is a value, not missing data, so canonical writes can preserve it.
- Reading a normalized value again, or reopening after its next write, produces
  the same business data. See the
  [decoder tests](../packages/review-core/test/domain-decoder.test.ts) and the
  [shared storage contract](../test/domain-storage-contract.test.ts).

## Operation history on document deletion

Both backends expire identifiable document operations in the transaction that
deletes the document. The operation ID stays reserved, and replays return
`OPERATION_EXPIRED`. The deletion itself retains its replay result. IndexedDB
also drops any saved request text from the expired record.

SQLite reads both scoped results and older result shapes. IndexedDB can use the
stored request to identify rows that lack a document ID. Older records that
contain no recoverable association, historical backups, and the original tables
retained by the SQLite representation conversion are outside this cleanup.

## Downgrading an installed version

Older application versions can still read most canonical fields, but a build
from before the canonical comment state change only knows `requestId`. It cannot
correctly finish or recover an in-flight send created by the current version.
Before downgrading, settle or stop in-flight sends; otherwise keep the newer
version. Keep this limitation alongside the data, not as a migration command.
