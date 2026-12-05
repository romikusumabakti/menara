# Database restore, previous version and Undo

Restoring a backup over a database never starts by destroying what is there.
Every restore keeps the version it replaced as a single **previous version**,
and the database's row on the Databases page offers **Undo restore**. The
mechanism depends on the database engine.

## The two mechanisms

| Mechanism | Used for | What a restore does | What is kept |
| --- | --- | --- | --- |
| Swap | Dedicated PostgreSQL and SQL Server | Loads the backup into a scratch database `D__restoring_<stamp>` next to `D`, then renames `D` to `D__previous` and the scratch to `D`. On PostgreSQL both renames run in one transaction. | The database `D__previous` |
| Safety dump | MySQL/MariaDB and shared PostgreSQL | Dumps `D` into the environment's backup folder first, then restores in place. If the dump fails, the restore does not start. | The file `D_previous_<stamp>.sql.gz` (`.sql` or `.bak` where the engine writes those) in the backup folder |

With a swap, a restore that fails while loading drops the scratch and leaves
`D` untouched. A restore that fails during the swap undoes its renames, or
says plainly that it could not tell which database now has which name (see
[Coded errors](#coded-errors-and-what-to-do)). Safety dumps are hidden from
the ordinary backup list and shown only with their database.

Scratch databases and `D__previous` are left out of the database lists,
pickers, backup targets, and the Assistant and MCP database tools.

## One previous copy

A database has at most one previous version. The next successful restore
replaces it: the old copy is removed only after the new restore has
succeeded, never before. Keeping an older version means taking a backup of it.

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
again from the copy. Renaming `D` in Menara renames its previous version with
it.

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
shows a note with **Keep as previous version**. Adopting records it, so Undo
and Delete work and the next restore replaces it. An unrecorded copy is never
dropped or overwritten silently: a restore that would collide with one stops
with `restoreNameReserved`.

## Disk needs

The live database, the previous copy and the scratch database exist side by
side during a restore, so peak disk use is **live + previous copy + the
restored size**. The preflight subtracts nothing for the previous copy,
because it is removed only after the swap has succeeded. When space is short,
the `diskFull` error adds the line "Delete the previous copy (size) to make
room." Deleting the previous version is often the fastest way to free the
space. The error also names the server and the path, and suggests freeing
space or deleting old backups.

## Coded errors and what to do

| Code | Meaning | What to do |
| --- | --- | --- |
| `restoreLocationBusy` | Another restore, undo or delete of the same database is running. | Wait for it to finish, then retry. |
| `restoreSwapBusy` | Sessions kept reconnecting through every attempt, so the restored database could not be swapped in. The live database is unchanged. | Stop the application that connects to it, or retry. |
| `restoreSwapFailed` | The swap failed. The message states where it stopped: `restored` (renames undone, the original is live), `unchanged` (nothing was renamed), or unknown. | For the first two, retry. For unknown, check the server's databases before doing anything else. |
| `restoreUndoFailed`, `databaseRenameFailed` | The same three states, for an Undo and for a rename. | As for `restoreSwapFailed`. |
| `restoreNeedsReview` | `D` is missing but leftovers (such as `D__previous` or a half-swapped name) are on the server. The restore did not start, so they are not buried under a new `D`. Undo is not offered meanwhile. | An engineer resolves the leftovers on the server: restore the previous version or remove them. |
| `restoreNameReserved` | A database named like a restore's own copy exists and is not one Menara recorded. | Rename or remove it, or adopt it if it is a genuine previous version. |
| `restoreDumpUnsupported` | A hand-made dump contains `\connect`, `CREATE DATABASE` or `DROP DATABASE`, which a restore does not run. | Use a dump of a single database without those statements. |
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

- It never drops a database it did not create or record. An unrecorded
  `D__previous` is shown for adoption, not removed.
- It never blocks connections to `D` while a restore loads: it sets no
  `ALLOW_CONNECTIONS false` or connection limit on it. Only at the swap does
  it end the sessions on `D` so the renames can run; a database that keeps
  getting reconnected reports `restoreSwapBusy` and stays unchanged.
- It never drops the live database before the new version is loaded.

## Verification status

The PostgreSQL swap, the safety dump paths and the bookkeeping are covered by
tests, including against a real local PostgreSQL. The SQL Server paths (the
`MODIFY NAME` steps, RESTORING-state cleanup and the compensating rename) have
been verified only against simulated command output so far; run one on a real
SQL Server before relying on them.
