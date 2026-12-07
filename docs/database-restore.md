# Database restore, previous version and Undo

Restoring a backup over a database never starts by destroying what is there.
Every restore keeps the version it replaced as a single **previous version**,
and the database's row on the Databases page offers **Undo restore**. The
mechanism depends on the database engine. Note the difference in failure
behaviour: a swap restore loads on the side, so a failed restore leaves the
live database untouched. A safety-dump restore runs **in place**, so after a
failed restore the way back is **Undo restore** from the safety file.

## The two mechanisms

| Mechanism | Used for | What a restore does | What is kept |
| --- | --- | --- | --- |
| Swap | Dedicated PostgreSQL and SQL Server | Loads the backup into a scratch database `D__restoring_<stamp>` next to `D`, then renames `D` to `D__previous` and the scratch to `D`. On PostgreSQL both renames run in one transaction. | The database `D__previous` |
| Safety dump | MySQL/MariaDB and shared PostgreSQL | Dumps `D` into the environment's backup folder first, then restores in place. If the dump fails, the restore does not start. | The file `D_previous_<stamp>.sql.gz` in the backup folder (always gzip-compressed SQL, whatever the engine) |

With a swap, a restore that fails while loading drops the scratch and leaves
`D` untouched. A restore that fails during the swap undoes its renames, or
says plainly that it could not tell which database now has which name (see
[Coded errors](#coded-errors-and-what-to-do)). A safety-dump restore replaces
`D` in place: if it fails part way, restore from the safety file with Undo.

Scratch and half-swapped leftovers of a database that is on the server, and
the recorded `D__previous`, are left out of the database lists, pickers and
backup targets, and only recorded safety files are hidden from the backup
list: the file the bookkeeping names in this backup folder, recorded by any
database location on the same server, since two locations can share a folder.
A `D__previous` or safety-dump-shaped file that Menara has no record of stays
visible, so it can be adopted or dealt with. Agents (MCP and the Assistant)
see the same lists through `list_databases`, `list_backups` and
`list_previous_copies`, and act through the same cores: `restore_database`
over a database, `undo_restore`, `delete_previous_copy`, `delete_backups` and
`drop_database` wait for the person's approval; `adopt_previous_copy` and a
restore into a new database (`newDatabase`) do not.

## One previous copy

A database has at most one previous version. The next successful restore
replaces it: the old copy is removed only after the new restore has
succeeded, never before. A previous version cannot be backed up or picked as
a backup target itself; to keep it for longer, **Undo restore** (it becomes
the live database), take a backup of `D`, then Undo again.

The copy is recorded per database location (the server and database service,
or the shared database binding), not per environment, so two environments
that point at the same database see the same previous version.

## Undo restore

On the Databases page (Manage tab) a database with a previous version has a
history button. It shows when the previous version was made, its size, which
backup replaced it and who restored it, with two actions:

- **Undo restore** (needs `database:restore`) puts the previous version back.
  The version that was live becomes the new previous version, so Undo is
  itself undoable: Undo again to return. For a safety dump, Undo is an
  ordinary restore of the dump, which first dumps the current state as the
  new safety copy.
- **Delete previous version** removes the copy for good, after a confirmation
  that says Undo will no longer be possible.

If `D` was dropped, its previous version stays. The Manage tab then lists
`D (dropped)` and offers **Restore previous version as D**, which creates `D`
again from the copy.

A copy recorded on another server (the database's service moved) cannot be
undone from here: Delete then only forgets Menara's record and leaves the
copy where it is.

### Renaming `D`

The previous version follows a rename of `D` to `E`, in the same run:

- Swap: `D__previous` is renamed to `E__previous` and the record follows. On
  PostgreSQL both renames are one transaction. On SQL Server the copy is
  renamed first, then `D`, and the copy is renamed back if the second step
  fails.
- Safety dump (MySQL/MariaDB, shared PostgreSQL): the file is renamed in its
  recorded folder to `E`'s safety name with the same stamp, so the next
  restore of `E` recognises and replaces it. If that name is taken or the
  rename does not happen, the file keeps its old name and the record still
  follows `E`; a file that is gone loses only its record.
- A rename is refused when `E` already has a previous version
  (`previousCopyExists`) or when `E__previous` already exists on the server
  (`restoreNameReserved`).

### Permissions

| Action | Swap copy | Safety dump |
| --- | --- | --- |
| Undo restore, Restore previous version as D | `database:restore` | `database:restore` |
| Delete previous version | `database:drop` | `database:backup` (a safety dump is a backup file) |
| Keep as previous version (adopt) | `database:drop` | not offered |

Buttons are disabled, not hidden, for roles that lack the permission. On a
shared host, a confined caller can act only on copies of databases they may
restore.

### Adopting an unrecorded copy

If a `D__previous` exists on the server but Menara has no record of it (for
example a restore finished the swap but its bookkeeping failed), the database
row gets the history button all the same, and its view shows a note with
**Keep as previous version**. Adopting records it, so Undo
and Delete work and the next restore replaces it. An unrecorded copy is never
dropped or overwritten silently: a restore that would collide with one stops
with `restoreNameReserved`.

## Disk needs

For a swap, the live database, the previous copy and the scratch database
exist side by side while the restore runs, so the real peak is **live +
previous copy + the restored size**. The preflight checks the database's data
directory against an estimate from the backup file (the larger of 2 GiB, 3 x
a `.gz` file, or 1.2 x a `.sql` or `.bak` file) and subtracts nothing for the
live database or the previous copy, because both stay until the swap has
succeeded. For a safety-dump restore, the preflight instead checks the backup
folder for room for the safety dump.

When the check fails on the place the previous copy lives in (the data
directory for a swap, the backup folder for a safety dump) and a copy exists,
the `diskFull` error adds "Delete the previous copy (size) to make room."
Without a copy there is no such line. The error names the server and path, and
suggests freeing space or deleting old backups.

## Coded errors and what to do

| Code | Meaning | What to do |
| --- | --- | --- |
| `restoreLocationBusy` | Another restore, undo or delete of the same database is running. | Wait for it to finish, then retry. |
| `restoreSwapBusy` | Sessions kept reconnecting through every attempt, so the restored database could not be swapped in. The live database is unchanged. | Stop the application that connects to it, or retry. |
| `restoreSwapFailed` | The swap failed. The message states where it stopped: `restored` (renames undone, the original is live), `unchanged` (nothing was renamed), or unknown. After a dropped connection Menara waits past the rename lock timeout and reports `unchanged` only once the swap's session is gone on the server; otherwise unknown. | For the first two, retry. For unknown, do not restore again before checking the server's databases: a new restore could replace the copy of the data as it was. |
| `restoreUndoFailed`, `databaseRenameFailed` | The same three states, for an Undo and for a rename. | As for `restoreSwapFailed`. |
| `restoreNeedsReview` | `D` is missing but leftovers (such as `D__previous` or a half-swapped name) are on the server. The restore did not start, so they are not buried under a new `D`. Undo is not offered meanwhile. The same code also marks a run that Menara's worker stopped during (failed at the next start) or that was delivered again after such a stop: a restore, undo, delete, drop or rename runs at most once and is never repeated on its own. | An engineer resolves the leftovers on the server: restore the previous version or remove them. For a stopped run, check the database and its previous version first; after an interrupted restore, Undo restore goes back to the version saved before it. |
| `restoreNameReserved` | Two cases. When creating or renaming a database: the name is shaped like a restore's own database (scratch or previous), which is reserved. When running a restore: a scratch or retiring database already exists, or a `D__previous` exists that Menara did not record. Nothing is overwritten. | Choose another name; or rename or remove the leftover, or adopt an unrecorded previous version. |
| `restoreTargetExists` | An agent's restore into a new database (`newDatabase`) found the database already there, when asked or when its run started (checked under the location lock). Nothing was replaced. | Choose a name that is not taken, or restore over the database (which waits for an approval). |
| `restoreDumpUnsupported` | A hand-made dump contains `\connect`, `CREATE DATABASE` or `DROP DATABASE`, which a restore does not run. | Use a dump of a single database without those statements. |
| `unsafeBackupFolder` | The environment's backup folder is not absolute (or is the root, or contains `..`), so a safety dump cannot be written and recorded there. Nothing changed. | Set an absolute backup path in the environment settings. |
| `restoreSafetyNameTaken` | The safety dump's file name is already taken in the backup folder, or is the file being restored. Nothing changed. | Retry in a few seconds (the name carries a timestamp). |
| `restoreLocationUnknown` | A shared database has no database host, so Menara cannot tell where its previous version is kept. Nothing changed. | Fix the environment's database settings. |
| `restoreLocationLockLost` | Menara's own database connection dropped while it held the lock on the database. The restore stopped before changing anything further. | Retry. |
| `previousCopyNotFound` | The database has no recorded previous version. | Reload the page. |
| `previousCopyStale` | The recorded copy is no longer on the server. Its record was removed and nothing else changed. | Nothing; the page no longer offers it. |
| `previousCopyExists` | The target name already has a previous version. | Delete that previous version first, or choose another name. |
| `databaseIsPreviousCopy` | The chosen name is itself a previous version of another database. | Undo or delete it from that database instead. |
| `previousCopyNotAdoptable` | The database keeps a safety dump, so there is no database to record. | None needed. |
| `previousCopyUseDelete` | A backup file is a database's safety dump. | Delete it as the previous version of that database. |

## What Menara never does

- It drops only databases matching its own scratch pattern, the recorded
  previous copy, and a `D__retiring` (the previous copy a swap retires) only
  when the record proves it is the copy being replaced. An unrecorded
  `D__previous` or `D__retiring` is shown, not removed.
- It never runs a restore, undo, delete, drop or rename twice: a run that its
  worker stopped during is failed for someone to check, not repeated.
- It never restores over a safety-dump copy that a restore which did not
  succeed saved (`restoreNeedsReview`): that copy is the version from before
  the failed restore. Undo restore it, or delete it first.
- It never blocks connections to `D` while a restore loads: it sets no
  `ALLOW_CONNECTIONS false` or connection limit on it. Only at the swap does
  it end the sessions on `D` so the renames can run; a database that keeps
  getting reconnected reports `restoreSwapBusy` and stays unchanged.
- In a swap restore it never drops or renames the live database before the
  new version is loaded. A safety-dump restore is in place by design; its
  safety file is written and recorded as the previous version before a single
  row is loaded.

## The Assistant's database login (SQL Server)

The Assistant's read-only login has a database user in `D`. A swap takes that
user along into `D__previous`; the restore drops it there right after the
swap, so the login reaches no previous copy, and enabling the Assistant's
access again does not count a recorded previous copy as "mapped elsewhere".
The restored `D` has the users its backup carries, as before this feature: a
backup of the same server keeps the Assistant's user, one from another server
may not. **Undo restore** drops the user from the new `D__previous` the same
way; the `D` it brings back is the copy whose user was dropped, so turn the
Assistant's database access off and on again to give the login its user back.

## Verification status

The PostgreSQL swap, the safety dump paths and the bookkeeping are covered by
tests, including against a real local PostgreSQL. The SQL Server paths (the
`MODIFY NAME` steps, RESTORING-state cleanup and the compensating rename) have
been verified only against simulated command output so far; run one on a real
SQL Server before relying on them.
