# Data upgrades

How a stored review profile moves from one format to the next, and where each
kind of change belongs. Read this before changing what is written to
`review.sqlite`.

## Three questions, three mechanisms

They look alike but answer different questions; keeping them separate is
deliberate.

| Question | Mechanism | Runs | Entry point |
| --- | --- | --- | --- |
| The rows changed shape (added a column, a table, a key) | Schema migration | Automatically, on open of the normalized store | `packages/storage-sqlite/src/migrations/index.ts` |
| The data is organized differently (normalized tables → aggregate state) | Representation conversion | Automatically, on open | `packages/storage-sqlite/src/kernel-migration.ts` |
| The data lives somewhere else (another home or another product) | Relocation / import | Only when a person asks | `scripts/migrate-data.mts` |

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

The two axes are independent: a profile can carry the current `layout` and still
hold normalized rows. A layout version is therefore never a proxy for whether
the aggregate state exists.

`npm run migrate:review-kernel-state -- --home <absolute path> --plan` prints the
coordinate without taking the profile lock and without writing anything.

## Invariants

1. **Convert on open.** Refusing a profile because it predates the current
   format is only acceptable when the conversion itself failed.
2. **Back up first.** Copy with `VACUUM INTO`, verify `integrity_check` and the
   row counts, keep the copy beside the database.
3. **Only add.** The conversion writes `review_kernel_state` and
   `review_kernel_operations`; every source row stays readable.
4. **Fail closed.** Validate before the first write. A failure leaves the
   profile untouched and repeats the same error next time.
5. **Idempotent.** Re-running is a no-op; a second open must not create a second
   backup.
6. **Never report success for work nobody reads.** Importing normalized rows
   into a profile that holds the aggregate state is refused, not merged.
7. **An offline recovery path, if offered, must exist in the shipped package.**
   A command that only works in this repository is not a recovery path.

## Adding a format change

1. Bump the version on the axis that changed (`DATA_LAYOUT_VERSION` for rows,
   `storageVersion` on the aggregate state for its organization).
2. Put the conversion in `storage-sqlite`. It runs where the data lives, so it
   must not depend on adapters, hosts or the retired services.
3. Keep it additive and retry-safe, with a verified backup.
4. Add a fixture for every stored representation the open path can meet. The
   `Record<DataRepresentation, …>` in `test/kernel-state-autoupgrade.test.ts`
   fails to compile until a new representation has one.
5. Note it in `CHANGELOG.md` and, if the user can observe it, in the package
   README.

## What CI enforces

- `node --test test/*.test.ts` — opening each stored representation yields the
  current one; a legacy profile keeps its documents and its backup; invalid rows
  abort before any write.
- `npm run verify:dsh-package` — the packaged `index.js` still contains the
  conversion and no longer contains the retired review services.
- `npm run verify:architecture` — adapters and apps do not reach into storage
  internals instead of using the kernel.

## Decisions

**The coordinate is derived, not stored.** The two axes keep recording
themselves where they belong (`cospace_data_layout` for rows, the aggregate
payload's `storageVersion` for organization), and `readDataState` derives the
answer from the tables themselves. A cached marker would be a second source of
truth that can disagree with the data it describes — and a stale "already
upgraded" marker is worse than no marker, because it turns a required
conversion into a silent skip. Do not add one; if a query needs to be cheaper,
cache it in memory for the life of a connection.

**No step registry yet.** There is one live conversion, so `readDataState` plus
a direct call is smaller and clearer than a planner. Introduce a registry when a
second axis actually needs runtime conversion — and only then, with two real
steps to shape it.

## Browser profile backup

`IndexedDbReviewStorage` exports every store verbatim, including rows the
current rules cannot parse: a backup is the user's last copy, so a read-time
filter must never shrink it. Three consequences:

- **Restore keeps unreadable rows** and reports `preserved`. Structural damage
  (a folder cycle, a missing parent folder, a document pointing at a missing
  folder) still rejects the file, because it cannot be repaired row by row.
- **Writes fail closed while such a row exists.** A directory write replaces the
  whole document set, so rewriting a partial tree would silently delete what
  this build could not parse. The transaction aborts with `UNSUPPORTED_SCHEMA`
  and reports row counts only.
- **Repair is explicit.** The backup dialog offers "Remove unreadable records"
  only after a successful export in the same session; it deletes just those rows
  and bumps the tree revision. Nothing prunes them automatically.

Export estimates the archive with a cursor before serializing it, so an
oversized profile fails with `RESULT_TOO_LARGE` plus `estimatedBytes` instead of
allocating the whole archive twice. A profile above the single-file ceiling can
still leave through parts: `exportBackupChunks` slices one JSON document into
ordered text parts and a manifest with per-part digests, and
`restoreBackupParts` joins them in order before running the same validation and
single-transaction restore. A missing or reordered part therefore fails as
invalid input instead of importing half a profile.
