# DB client

The DB client opens an environment's databases from the Databases page:
the **Data** tab to browse and edit table rows, the **SQL** tab to run
statements. It connects with the engine's own driver over the server's
SSH connection, with logins made only for it, never with the database's
admin or the app's role.

The logins are the security barrier. Everything else (the access badge,
statement classification, the typed confirm) helps people avoid mistakes;
it does not stop a determined user. The engine refuses what the login may
not do.

## Who gets which access

Access is decided per user and environment, from the user's role on the
project and the environment's kind. Two project permissions drive it:
`database:query` (the engineer and QA role sets) and `database:queryFull`
(the engineer set only). Org admin and infra see every project with the
engineer set.

| Environment kind | Org admin or infra | Engineer | QA, BA, PM | Viewer, observer, staff |
| --- | --- | --- | --- | --- |
| `dev`, `qa`, `sandbox`, `demo` | **Full** | **Full** | **Data** | **None** |
| `release`, `prod`, no kind | **Full**, elevated | **Read** | **Read** | **None** |

- **Full**: the full login. Reads, writes rows and changes the schema.
- **Data**: the data login. Reads and writes rows only; the engine refuses
  DDL and procedure calls.
- **Read**: the read-only login. The engine refuses every write.
- **None**: the Data and SQL tabs are not shown. The same goes for a
  project the user can't see.
- **Elevated** (org admin or infra on `release`, `prod` or no kind): full
  access, but every statement that is not a read, and every grid edit,
  needs the typed confirm. While DB client access is off there, they read
  with the read-only login instead (the badge says why), as long as that
  login is on.

On a database that lives on a shared database host, Data access falls back
to Read: a shared binding has no data login (its own role owns the
database). Full access there uses the binding's role, and only while DB
client access is on for the environment: turning it off closes those
sessions too, and the next call gets `dbClientDisabled`.

The access badge on both tabs shows the level and why.

## The logins

DB client access is turned on per environment under **Settings ›
Database** (needs `environment:update` on the project and the org
`server:manage` permission, that is admin or infra). Turning it on creates
two logins on the database server; turning it off drops them. The read-only
login is the Assistant's, turned on with the Assistant's toggle on the same
tab.

| Login | Name | Used for |
| --- | --- | --- |
| Full | `menara_rw_<db>` | Full sessions |
| Data | `menara_dw_<db>` | Data sessions |
| Read-only | `menara_ro_<db>` | Read sessions (shared with the Assistant) |

`<db>` is the environment's database name lowercased to `[a-z0-9_]`; a name
that had to be changed or cut gets a hash suffix, so two databases never
share a login. No login is ever a superuser or a member of any role. Each
gets its rights on a database the first time that database is opened at its
level.

What each login gets per database:

| Engine | Full | Data | Read-only |
| --- | --- | --- | --- |
| PostgreSQL | CONNECT, CREATE, TEMP; USAGE + CREATE on the non-system schemas; every table right except TRIGGER; ALL on sequences and functions; default privileges both ways (owners' new objects usable by the login, the login's objects usable by the owner and readable by the read-only login). Connection limit 20. | CONNECT, TEMP; USAGE on the non-system schemas; SELECT, INSERT, UPDATE, DELETE on tables; USAGE, SELECT, UPDATE on sequences; default privileges for what the owners, the app role and the full login create next. Connection limit 20. | CONNECT; USAGE + SELECT; `default_transaction_read_only`. Connection limit 10. |
| SQL Server | A user in `db_owner`. Refused in a TRUSTWORTHY database owned by a sysadmin. | A user in `db_datareader` and `db_datawriter` only. | A user in `db_datareader` only. |
| MySQL/MariaDB | `'menara_rw_<db>'@'%'` with ALL on `<db>.*`, no global privilege, no GRANT OPTION. | `'menara_dw_<db>'@'%'` with SELECT, INSERT, UPDATE, DELETE and CREATE TEMPORARY TABLES on `<db>.*`, no EXECUTE. | SELECT on `<db>.*`. |

On PostgreSQL both provisioned logins time out idle sessions on the server
side too: `idle_in_transaction_session_timeout` 10 minutes and
`idle_session_timeout` 30 minutes (PostgreSQL 14 and later). MySQL
sessions set `wait_timeout` to 30 minutes.

Before a login is stored, Menara checks it can log in and that a wrong
password is refused. If the server lets a login in with a wrong password
(`trust` in `pg_hba.conf`), the logins would be no barrier, and enabling
stops with `dbClientTrustAuth`.

An environment enabled before the data login existed has none: turn access
off and on again to create it.

**Restored SQL Server databases** bring their users along: a backup made
while access was on (on this server or another) holds users named like
Menara's logins whose SIDs match no login here. A restore drops these
orphaned `menara_ro_*`, `menara_rw_*` and `menara_dw_*` users from the
restored database (schemas they own go to `dbo`); should one remain, the
first open remaps it to the current login (`ALTER USER … WITH LOGIN`)
before checking its roles. A user of that name that belongs to any other
existing login is still refused (`dbClientLoginExists`).

### Residual risks

These are known and accepted:

- **SQL Server full login**: `db_owner` can create DML triggers, and a
  trigger runs as whoever writes the table, often the app's `sa` login.
  Engineers only.
- **PostgreSQL full login**: CREATE on a schema allows objects that shadow
  names other roles resolve through their `search_path` (the
  CVE-2018-1058 pattern), and triggers on tables it created itself.
- **PostgreSQL data login**: keeps PUBLIC's EXECUTE on existing functions
  (a SECURITY DEFINER function runs as its owner), and before PostgreSQL
  15, PUBLIC's CREATE on the `public` schema unless the database revoked it.
- **PostgreSQL read-only login**: keeps PUBLIC's EXECUTE too. A SECURITY
  DEFINER function that writes runs with its owner's rights, and
  `default_transaction_read_only` is only a default the session may switch
  off (`BEGIN READ WRITE`), so a read session can change data through such
  a function. Revoke EXECUTE from PUBLIC on those functions where that
  matters.
- **MySQL/MariaDB restore behind an open grid transaction**: a transaction
  left open in the Data or SQL tab holds metadata locks on the tables it
  touched. A restore (or any DDL) on that database waits behind them until
  the transaction ends: committed or rolled back by the user, or rolled
  back by the 5-minute idle rule.
- **MySQL/MariaDB**: every login has a `'%'` account, because the tunnel
  reaches the engine from the container network, not its loopback.
  Whatever reaches the engine's port can try the generated 32-character
  passwords.
- **Databases on one server**: the DB client refuses another environment's
  configured database and the restore copies of any database. On a server
  or container that several environments share, a database that no
  environment has configured can still be opened by any of them.
- **SQL Server `datetimeoffset`** values come back as the same instant in
  `+00:00`; the driver drops the stored offset. Grid edits keyed on them
  still match, because SQL Server compares the instant.

## Which databases can be opened

The configured database, and any other database the server lists the way
the Databases page does, except:

- restore copies and scratch databases (`__previous`, `__restoring_*`,
  `__swapping`, `__retiring`);
- another environment's configured database on the same server and
  service, and its restore copies (case-insensitive on SQL Server and
  MySQL);
- on a shared binding, anything but the binding's own database.

Any of these is refused with `dbClientDatabaseNotAllowed`. The Data and SQL
tabs' database picker doesn't offer other environments' databases nor, on a
shared binding, anything but its own.

A `USE` to another database (SQL Server, MySQL/MariaDB) is a destructive
statement (typed confirm). If a run leaves the session in another database
anyway, the session is closed, any open transaction rolled back (recorded
with reason "session closed"), the run is recorded with the error, and the
call answers `dbClientDatabaseChanged`. Pick the other database in the
picker instead.

## How it connects

Each session is one engine connection, opened through the SSH connection
Menara already has to the server:

- **Docker or Podman container**: to the container's IP on its network
  (the shared host's configured network, else the first one), resolved again
  for every new connection, so a container that moved is found.
- **systemd**: to `127.0.0.1` on the server.
- **Shared database host**: to the host's container.
- **Kubernetes**: not supported (`dbClientUnsupportedRuntime`).

SSH TCP forwarding must be allowed (`AllowTcpForwarding`), else
`dbClientForwardingDisabled`.

### Exec bridge

Rootless Podman containers often have an IP the host itself can't reach.
When a 5-second probe of the container IP fails, the session goes through
the container instead:

```sh
<docker|podman> exec -i '<container>' bash -c "trap '' PIPE TERM HUP INT; exec 3<>/dev/tcp/127.0.0.1/<port>; cat <&3 & r=\$!; cat <&0 >&3 & w=\$!; exec 3>&-; wait -n; kill -KILL \$r \$w 2>/dev/null; wait"
```

The container needs `bash` (4.3 or later). The bridge ignores the signals
`docker exec` may forward, and kills and reaps its own children, so the
engine (often PID 1 in its container) never reaps a signalled child: a
PostgreSQL PID 1 would treat that as a crash and restart.

Each bridged session is an SSH session channel. Menara opens another SSH
connection to the same server beyond 8 channels on one; if the server
refuses a channel (`MaxSessions`), the open fails with
`dbClientTooManySessions`.

## Sessions

- One session per user, environment and database, shared by the Data and
  SQL tabs and by several browser tabs of the same user.
- One statement at a time: a second one gets `dbClientBusy`.
- An open transaction with no activity for **5 minutes** is rolled back
  (recorded with reason `idle`).
- A session with no activity for **15 minutes** is closed.
- Sessions are closed, any open transaction rolled back and recorded, when
  DB client access or the read-only login is turned off, when the user's
  access level changes, and when the environment's teardown starts.
- Read sessions stop a statement after 5 minutes.
- A lost connection is reported once (`dbClientConnectionLost`); the next
  call opens a new session. Its transaction is gone.

## Typed confirm

Each statement is classified before it runs:

- **read**: SELECT, SHOW, EXPLAIN without ANALYZE, and the like;
- **write**: INSERT, UPDATE or DELETE with a WHERE, CREATE, MERGE,
  transaction control, SET;
- **destructive**: DROP, TRUNCATE, ALTER, RENAME, GRANT, REVOKE, UPDATE or
  DELETE without a WHERE, `SELECT … INTO`, EXEC/EXECUTE/CALL/DO/COPY,
  `USE`, `CREATE OR REPLACE`, remote calls (OPENQUERY, dblink), and
  anything not recognised.

Which statements need the user to type the database's exact name
(case-sensitive, checked by the server):

| Session | Needs the confirm |
| --- | --- |
| Full or Data | destructive statements |
| Read | nothing (the engine refuses writes) |
| Elevated (admin or infra on `release`, `prod`, no kind) | every statement that is not a read, and every grid edit |

The server refuses an unconfirmed run with `dbClientConfirmRequired`,
naming the statements by number; the SQL tab lists them in a dialog with
the name field.

Classification is a convenience, not a control: a function that writes,
called from a SELECT, is classified read. The login decides what actually
runs.

## SQL tab

- PostgreSQL, SQL Server and MySQL/MariaDB dialects, with completion from
  the database's tables and columns.
- Run all, run the selection, or run the statement at the cursor
  (Ctrl/Cmd+Enter runs all). Statements run one at a time and the run stops
  at the first failure. SQL Server runs batch by batch, split on `GO`.
- One result tab per statement (per batch on SQL Server), with column types,
  row counts, duration and rows affected. A statement that returns several
  result sets shows the first one.
- Cancel stops the running statement.
- **History**: the user's own runs, private to them, kept 90 days and up to
  500 runs per user and database. Results are never stored.
- **Saved queries**: private, or shared with the project. Only the author
  changes one; the author or an org admin deletes a shared one.

## Data tab

- A tree of schemas, tables and views with row estimates.
- Server-side sort and filters (equals, not equals, less or greater,
  contains, starts with, is null, is not null; at most 20).
- Paging: **keyset** (by the primary key) when the table is unsorted or
  sorted by its primary key columns, so no row is skipped or repeated while
  others write. Any other sort, a table without a primary key, and a view
  use **offset** paging, and the grid says so.
- Edits: double-click, Enter or F2 on a cell; delete or add rows. Rows
  are identified by their whole primary key, so a table without one, a view
  and a read session are read-only. Key cells of existing rows, binary cells
  and cut cells can't be edited.
- **Review changes** shows the exact statements and parameters. **Apply**
  runs them in an open transaction; a failure rolls the whole transaction
  back. A banner then offers **Commit** and **Roll back**, with the time
  left before the idle rollback. The banner belongs to its database:
  another database (picked on the SQL tab) shows its own state, and Commit
  always ends the transaction of the database it is shown for. The Data
  tab's database picker is locked while a transaction is open.

## Agents

MCP clients and the Assistant use the same cores, logins and access rule as
the Data and SQL tabs, as the person they act for:

| Tool | Does | Scope (MCP) |
| --- | --- | --- |
| `get_db_client_access` | The access level, engine and configured database | `database:read` |
| `list_tables` | Schemas, tables and views with columns | `database:read` |
| `query_database` | Read-only statements, enforced by the engine (below); a statement classified as a change is refused first (`dbClientWriteNeedsExecute`) | `database:read` |
| `read_table`, `fetch_more_rows` | A table page; the next rows of a result | `database:read` |
| `cancel_query` | Cancels the agent's running statement | `database:read` |
| `rollback_transaction` | Rolls back the agent's own open transaction (never asks) | `database:read` |
| `list_db_client_history` | The person's own SQL run history on a database (90 days, 50 a page) | `database:read` |
| `list_saved_queries`, `create_saved_query`, `update_saved_query`, `delete_saved_query` | The saved queries of a project (own and shared); they change no database, so they need no DB client access and no environment rule; a delete asks for an approval | `database:read` |
| `execute_sql` | Any statement | `databases:write` |
| `apply_table_edits`, `commit_transaction` | Grid edits in a held transaction, and its commit | `databases:write` |

- **Read-only is enforced by the engine**: on PostgreSQL and MySQL/MariaDB
  a `query_database` run is one `READ ONLY` transaction, rolled back at its
  end, so a function that writes, called from a SELECT, is refused; it is
  refused with `dbClientTransactionOpen` while the agent's session holds an
  open transaction (query inside it with `execute_sql`, or end it). SQL
  Server has no read-only transaction: its `query_database` runs on the
  read-only login, in a session of its own (`dbClientReadOnlyLoginMissing`
  while that login is off).
- **Own sessions**: an agent's sessions are keyed by its MCP client or
  Assistant conversation, never shared with the person's tabs, so neither
  sees the other's open transaction. The session rules (one statement at a
  time, idle rollback and close) are the same.
- **Approval instead of the typed confirm**: a call waits for the person's
  approval (the approval page) where the tabs ask for the database name:
  destructive statements in full and data sessions, and every non-read
  statement and grid edit under the admin/infra elevation. On `demo`, every
  non-read call waits for an approval. A call that runs on the read-only
  login (read access, an elevation whose full login is off, data access on
  a shared binding) asks for nothing; the login refuses the write. An
  approved call runs as confirmed. The approval shows the exact SQL (lines
  holding a credential redacted); the activity rows keep it without
  literals.
- **Audit**: the same activity rows, with the channel, the client or
  conversation, and the approval used. Agent runs are not added to the
  person's SQL history.
- **Bounds**: 100 rows a page (`fetch_more_rows` for the next 100; the
  same 50,000 kept rows), cells cut at 32 KiB and marked in
  `truncatedCells`.
- **Results** are not masked; text cells pass the secret-line filter the
  agents get on logs and files.

The Assistant's earlier read-only database tools (a separate query path with
masking) are retired; the read-only login they used stays as the DB client's
read login.

## Values and limits

| Limit | Value |
| --- | --- |
| Rows per page ("Load more", grid pages) | 1,000 |
| Rows kept per result | 50,000 (then `truncatedBy: rows`) |
| Rows kept in memory | 64 MiB per session, 256 MiB per Menara process (then `truncatedBy: memory`) |
| Cell size | 64 KiB, then cut and marked; the full value is not fetched |
| Rows a statement hands over before they are cut (SQL tab) | 50 at a time |
| Script length | 1,000,000 characters |
| Grid edits per apply | 1,000 |
| Data tab filters | 20, each value at most 4,096 characters |
| Saved queries | 500 per user and project; text up to 100,000 characters |

On the Data tab the engine itself cuts unbounded columns (PostgreSQL
`text`, `varchar` without a length or longer than 64 KiB, `json`, `jsonb`,
`xml`, `bytea`; SQL Server `(n)varchar(max)`, `varbinary(max)`, and
`text`, `ntext`, `image` and `xml` cast to their max types first; MySQL
`mediumtext`, `longtext`, `json`, `mediumblob`, `longblob`) to 64 KiB and
one more character (text) or byte (binary), so a multi-megabyte value never
reaches Menara whole; key columns are never cut. On PostgreSQL the Data tab
shows `json`/`jsonb` in the engine's own text form. The SQL tab can't cut
inside the engine (the statement is the user's): it reads 50 rows at a time
and cuts each batch before the next.

Dates and times are shown as the engine's own text (no time-zone
conversion, all fractional digits). Binary cells are shown as hex, JSON and
array cells as JSON text.

## Audit

Every run is one activity entry, `database.queryRun`, with the database,
the statement kinds, the statements with every literal replaced by `?`
(`redactLiterals`), duration, rows affected, the outcome and whether it was
confirmed. Grid edits are recorded the same way. Commits and rollbacks are
`database.transactionCommitted` and `database.transactionRolledBack` (with
the reason: user, idle, session closed, error, connection lost). No literal,
result or password is ever recorded. Turning access on or off is
`environment.dbClientAccess`.

The history keeps the unredacted text, visible only to its author.

## Coded errors

Errors carry a stable `code` and `params`; the wording is in
`messages/*.json` (`actionErrors`).

**Turning access on or off**

| Code | Meaning |
| --- | --- |
| `dbClientUnavailable` | The database's engine, name or admin password isn't set, or it runs on Kubernetes. |
| `dbClientLoginExists` | A login with that name exists and isn't this environment's. Remove or rename it on the server. |
| `dbClientProvisionFailed`, `dbClientDropFailed`, `dbClientGrantFailed` | The server refused the change; the reason is redacted. |
| `dbClientTrustAuth` | The server accepted a wrong password: require password authentication first. |
| `dbClientTrustworthy` | A TRUSTWORTHY SQL Server database owned by a sysadmin: turn TRUSTWORTHY off or change the owner. |
| `dbClientPreflightFailed` | The login could not be checked. |
| `dbClientBindingPasswordMissing` | The shared binding's password variable is missing or not a secret. |
| `dbClientAccessBlocksRebind`, `dbClientLoginRecorded`, `projectHasDbClientLogins` | Turn DB client access off before moving the database or deleting the environment or project. |

**Opening a database**

| Code | Meaning |
| --- | --- |
| `dbClientNoDatabase` | The environment has no database. |
| `dbClientDatabaseNotAllowed` | Not one of this environment's databases. |
| `dbClientDisabled` | DB client access is off (a shared binding's full access too). |
| `dbClientReadOnlyLoginMissing` | Read access needs the Assistant's read-only login, which is off. |
| `dbClientDataLoginMissing` | No data login: toggle access off and on, or the database is on a shared host. |
| `dbClientLoginMissing` | The login is gone from the server: toggle access off and on. |
| `dbClientForwardingDisabled` | SSH TCP forwarding is off. |
| `dbClientUnreachable`, `dbClientTimeout`, `dbClientTls`, `dbClientAuthFailed` | The engine can't be reached, didn't answer, failed TLS or refused the login. |
| `dbClientUnsupportedRuntime` | Kubernetes. |
| `dbClientTooManySessions` | The SSH server refused another session (`MaxSessions`). |
| `dbClientConnectionLost` | The connection closed; open the database again. |
| `teardownRunning` | The environment is being torn down. |

**Running statements and edits**

| Code | Meaning |
| --- | --- |
| `dbClientBusy` | A statement is already running in this session. |
| `dbClientConfirmRequired` | Type the database name to run the listed statements. |
| `dbClientPermissionDenied` | The engine refused it for this login (engine code and redacted message). |
| `dbClientStatementFailed` | The statement failed (engine code and redacted message). |
| `dbClientCancelled`, `dbClientStatementTimeout` | Cancelled, or stopped by the read-session timeout. |
| `dbClientNoTransaction`, `dbClientTransactionAborted` | No transaction is open, or a failed statement made the engine roll it back. |
| `dbClientCursorExpired` | The kept rows are gone (a newer run, or the session closed). |
| `dbClientDatabaseChanged` | The run switched the session to another database (`USE`); the session was closed and its transaction rolled back. |
| `dbClientNoPrimaryKey`, `dbClientInvalidEdit`, `dbClientReadOnlyAccess` | The edit can't be applied. |
| `dbClientWriteNeedsExecute`, `dbClientTransactionOpen` | An agent's `query_database` holds a change, or its session has a transaction open. |
| `dbClientInvalidRead` | A Data tab read with an unknown column, operator, cursor or limit. |
| `dbClientScriptTooLarge`, `dbClientRequestTooLarge` | Too long a script or request. |
| `dbClientSavedQueryInvalid`, `dbClientSavedQueryReadOnly`, `dbClientSavedQueryLimit` | Saved-query rules. |

Engine messages are passed through `redactEngineError` and cut at 500
characters; SQL Server duplicate-key messages lose their key values.

## Known gaps

- **Kubernetes**: not supported.
- **Engines and runtimes verified end to end**: SQL Server 2022 and MySQL
  8.4 in rootless Podman containers on a remote host, through the exec
  bridge (enable, queries, typed confirm, Data tab, a restore and its
  undo); MariaDB 11 in local containers. Rootful Docker and the direct
  tunnel to a container IP are covered by unit tests only.
- **SQL tab on SQL Server**: `decimal`/`numeric` values beyond 15
  significant digits and `money` values lose precision (the Data tab reads
  decimals as text and keeps them exact).
- **Shared bindings** through the DB client are covered by unit tests
  only, not end to end.
- **Engine-side cut**: the Data tab's cut covers the types listed under
  Values and limits only. PostgreSQL arrays, `hstore` and `tsvector`, and
  SQL Server spatial and CLR types, reach Menara whole and are cut after.
  PostgreSQL `character(n)` is never cut (a text cast would drop its
  trailing blanks).
- **Same-server restore across environments**: restoring environment A's
  SQL Server database into environment B's on the same server keeps a user
  of A's live `menara_rw_<A>` login in B's database (it is not an orphan).
  The DB client's boundary never opens B's database as A, but the user stays
  until A's access is turned off or the user is dropped by hand.
- **Assistant enable after an outside restore**: turning the Assistant on
  still refuses an orphaned `menara_ro_*` user in the environment's
  database. Restores made by Menara remove these; a restore done outside
  Menara does not (drop the user by hand).
