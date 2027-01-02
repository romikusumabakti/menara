# MCP server

Menara is an [MCP](https://modelcontextprotocol.io) server, so people can work
with it from their own AI clients: ask why a deploy failed, list the issues
assigned to them, look at a table, move an issue or deploy a build to a dev
environment, without opening the UI.

Each person signs in with their own Menara account and approves the client
once. The agent then sees and does exactly what that person's role allows,
narrowed to the scopes they granted. A role change, a project-membership
change or a ban applies to the very next call.

MCP clients and the in-app Assistant share one list of actions, the same
approvals and the same environment rule: see [`agents.md`](agents.md).

The endpoint is `https://<your instance>/api/mcp` (Streamable HTTP, stateless;
MCP 2026-07-28, and 2025-11-25 clients through the SDK's legacy handling). The
exact URL is shown in Account › Connected apps and in Admin › Instance › MCP.

## Turning it on

The server is off on a new install. An admin turns it on in Admin › Instance ›
MCP with **Allow MCP clients**. While it is off, `/api/mcp`, the OAuth
endpoints under `/api/auth/oauth2/*` and the discovery documents answer 404,
and every connected app stops at its next call. Grants are kept, so turning it
back on restores them. A switch reaches every app process within 5 seconds.

## What it exposes

One tool per action the person's role may do somewhere (the action registry,
[`agents.md`](agents.md#actions)). Read tools (scope `read`, always granted)
run on the same code as the Assistant's, with the same per-person scoping,
secret and personal-data filters and limits.

| Scope | Tools |
| --- | --- |
| `read` | projects, issues, their attachments (`list_issue_attachments`, `read_issue_attachment`) and test runs (`list_issue_test_runs`), saved views, labels, the Jira link (`get_jira_link`), the overview, people, recent activity, environments and their status, domain, storage and teardown, builds, deploys, deploy targets, the deploy lock, releases (`list_releases`, `get_release_download`, `list_release_config_environments`), importable repositories, servers and service logs, code (list, read, search, and `compare_code` between two environments or branches), commit history, knowledge, the mock clock (`get_mock_time`), runs (`get_run`, `list_environment_runs`), the Databases page's lists (`list_databases`, `list_backups`, `list_previous_copies`), variable names (never values) and templates, the person's own notifications and profile (the notifications of team chat channels name the channel and who wrote, never the text), captured mail and Mailpit settings (`mail:read`), people, invitations and the access matrix, project groups, members and sources, servers in detail (usage, preflight, authorized key line), database hosts, Proxmox, tunnels and Cloudflare, the S3 connection location, server files (`list_server_files`, `get_server_folder_stats`, `read_server_file`), provisioning and the setup previews, the service catalog, and the instance's admin pages (backups, updates, SSH key, branding, MCP, archives, Assistant settings and usage, CI and Jira connections). A read the UI guards with a strong sign-in runs under a strong-read grant; required on every grant |
| `database:read` | the DB client's reads: `get_db_client_access`, `list_tables`, `query_database` (read-only, enforced by the database: a read-only transaction, on SQL Server the read-only login), `read_table`, `fetch_more_rows`, `cancel_query`, and `rollback_transaction` (the agent's own transaction); and the person's own editor data, which touches no database: `list_db_client_history`, `list_saved_queries`, `create_saved_query`, `update_saved_query`, `delete_saved_query` (a delete waits for an approval). Results go to the AI model the client uses, unmasked, 100 rows at a time and cells cut at 32 KiB (see [DB client](db-client.md#agents)). |
| `chat:read` | team chat channels: `list_chat_channels`, `read_chat_channel`, `read_chat_thread`, `search_chat`; never direct messages (see [Agents](agents.md)) |
| `issues:write` | `create_issue`, `update_issue`, `add_issue_comment`, `set_issue_status`, `bulk_update_issues`, `record_test_run`, `delete_issue`, `bulk_delete_issues`, `delete_issue_attachment`, `create_saved_view`, `delete_saved_view`, the Jira link (`link_jira_project`, `unlink_jira_project`, `sync_jira_project`, `refresh_jira_status_map`), and run acknowledgements (`acknowledge_failed_runs`, `unacknowledge_runs`; the role needs `run:acknowledge`) |
| `knowledge:write` | `create_document`, `update_document`, `move_document` |
| `deploys:write` | `deploy`, `rollback`, `lock_deploys`, `unlock_deploys`, `force_unlock_deploys`, `create_deploy_target`, `update_deploy_target`, `delete_deploy_target`, `create_release`, `update_release_notes`, `delete_release`, `import_repository` |
| `databases:write` | `create_backup`, `set_backup_note`, `create_database`, `rename_database`, `drop_database`, `restore_database` (over a database, or into a new one with `newDatabase`), `delete_backups`, `undo_restore`, `adopt_previous_copy`, `delete_previous_copy`; the DB client's writes: `execute_sql`, `apply_table_edits`, `commit_transaction` |
| `services:write` | `control_service` (restart, start or stop a service; start and stop need an engineer) |
| `clock:write` | `set_mock_time` (travel, freeze, advance or reset the mock clock; durations are ISO-8601 with D, H, M and S units only, such as `PT90M` or `P3D` (weeks, months and years are refused); an environment on the legacy clock refuses freeze) |
| `profile:write` | the person's own notifications and profile: `mark_notification_read`, `mark_all_notifications_read`, `set_notification_preferences`, `update_my_profile`, `set_my_status`, `clear_my_status`, `set_my_accent_color`, `set_my_motif`, `set_my_time_zone`, `set_my_locale`, `remove_my_avatar` (waits for an approval); the reads (`list_notifications`, `get_unread_notification_count`, `get_notification_preferences`, `get_my_profile`) are `read` |
| `chat:write` | `send_chat_message`: a message or a reply in a team chat channel, in the person's name and marked with the client's; reading is `chat:read` (see [Agents](agents.md)) |
| `mail:write` | `delete_mail` (waits for an approval), `save_mailpit_settings` (the password is write-only; an empty URL disconnects and waits for an approval) and `test_mailpit_connection`; the reads (`is_mail_configured`, `list_mail`, `get_mail`, `get_mail_source`, `get_mailpit_settings`) are `read` and follow the project's `mail:read` |
| `variables:write` | an environment's variables: set, regenerate, apply a template, import, delete, switch `.env` management, and the project's variable templates. Values are write-only and never returned; an escrowed variable cannot be changed or deleted by an agent |
| `servers:write` | servers (create, update, delete, bulk delete, connection tests, SSH key moves, host-key trust, preflight and disk checks), database hosts, Proxmox, tunnels and remote tunnels, the Cloudflare account and zones; the reads are `read` (an environment's S3 storage is `environments:write`) |
| `files:write` | the server file explorer's changes: save, create folder, rename, move, copy, compress and delete. Every change waits for a strong approval; reads (`list`, `read`) follow `read` and the strong-read grant |
| `commands:run` | `run_command`: a command on a server. Every call waits for a strong approval (see [Commands and server files](agents.md#commands-and-server-files)) |
| `people:write` | people and projects: invitations, role changes, profile edits by an admin, offboarding and deleting people; project add, edit and remove, groups, members and sources. Resetting someone's two-factor stays UI-only |
| `admin:write` | instance settings: backups (`run_instance_backup`, `acknowledge_instance_backup`, `save_instance_backup_settings`, and the destination: `save_backup_destination`, `test_backup_destination`, `clear_backup_destination`), update settings, the instance SSH key (`rotate_instance_ssh_key`, `move_all_servers_to_key`), branding, the MCP switch, Assistant settings, CI and Jira connections, and the service catalog (`register_services`, `commit_service_pipeline_file`, `rotate_service_notify_secret`). Restoring a backup, applying an update, restoring the safety backup, the secrets-key check and the Jira webhook URL are UI-only |
| `environments:write` | `create_environment`, `update_environment`, `delete_environment`, `start_teardown`, `retry_teardown`, `cancel_teardown`, `set_environment_domain`, `adopt_environment_domain`, `remove_environment_domain`, `set_environment_storage`, `test_environment_storage`, `remove_environment_storage`, `enable_db_client_access`, `disable_db_client_access`, `enable_assistant_db_access`, `disable_assistant_db_access` |

Setup and provisioning (the setup wizard, service provisioning) use
`environments:write`; the DB client's saved queries and history use
`database:read`.

Clients may also ask for `offline_access` (refresh tokens). Every write runs
the same permission check as the matching UI action, respects deploy locks,
and is recorded in the activity log as the person, "via <client>". Secrets
are write-only: no tool returns a secret value.

Tools are listed by the person's role, whatever scopes the grant holds, so an
agent learns what its person can do. The scope is checked when a tool is
called (see Scopes and step-up below). Earlier tool names keep working.

### Repository code

Files and patches reach the client with the credential lines Menara recognizes
replaced (best effort); `read_file` counts them in `hiddenLines`. Hosts, user
names and personal data in the files are sent. `environment` or `branch` (not both)
reads another version of the project's code. See [Repository
code](agents.md#repository-code).

### The environment rule and approvals

A change on an environment whose kind is `dev` runs at once, unless it
cannot be taken back (a drop, a delete, a restore over a database, an undo, a
teardown), stops a service, or is an action the UI guards with a strong
sign-in: those wait for the person's approval. On a
`demo` environment every change waits for an approval. On `release`, `prod`
or an environment with no kind set a change is refused with the code
`agentEnvironmentReadOnly`, before anything is queued or written; for an org
admin or infra it waits for an approval instead. Reads work wherever the
person's role allows. The DB client tools follow the DB client's own access
rule instead (see [DB client](db-client.md#agents)). The full rule is in
[`agents.md`](agents.md#approvals).

A call that waits for an approval creates an approval page
(`/approvals/<id>`) and a notification for the person; nothing runs until
they approve it there. The client is told in the form it understands:

- 2026-07-28 clients that support URL elicitation get an input-required
  result with the page's URL; once the person is done, the client repeats the
  call and it runs.
- 2025-11-25 clients get the URL elicitation error (`-32042`) with the URL.
  The endpoint is stateless, so it cannot see whether a 2025-era client
  declared URL elicitation: every 2025-11-25 call gets the error, and its
  message says to approve on the page and call the tool again with the same
  arguments.
- Any other client gets a tool error `approvalRequired` with the URL and the
  approval id: approve it, then call the tool again with the same arguments.

An approval is good for one call with exactly the same arguments, from the
same client, and expires after 10 minutes. Approving one the UI guards with
a strong sign-in needs a strong sign-in. A denied or expired approval answers
`approvalDenied` or `approvalExpired`.

### Strong reads

A read that needs a strong sign-in in the UI runs over MCP only under a
strong-read grant for the person and the client: the first call answers
`approvalRequired` with the grant's URL, the person approves it with a
strong sign-in, and for the next 30 minutes the client's strong reads run.
A grant covers reads only and can be revoked on its approval page; every
strong write still needs its own approval. See
[Strong-read grants](agents.md#strong-read-grants).

An admin who is impersonating a user cannot connect MCP clients for that
user: no grant is issued while a session is impersonated.

### Knowledge edits

`update_document` changes a document by exact text replacement: each edit
gives an `oldText` that must occur exactly once and the `newText` for it, and
nothing is written unless every edit applies. The call carries the `version`
that `read_knowledge` returned; if the document has a newer version by the
time of the write (someone saved meanwhile), the call is refused with
`versionConflict` and the current version, and the agent reads again and
retries. Edits apply to the stored text, so they are refused with
`documentHasHiddenText` (params `redactedLines`, `truncated`) on any document
whose `read_knowledge` view withholds text: one with redacted secret lines, or
one longer than the 64 KB the view shows. The check runs before any matching,
so whether a quote matches never depends on hidden text; otherwise an edit
could rewrite a redacted line until the secret filter stops hiding it, or
probe the hidden text through match and no-match answers. The title and
publish state of such a document can still change; its text is edited in the
web UI. `create_document` and `move_document` name a collection by id, exact
name or slug of its name; two collections that match are refused with
`ambiguousCollection` and their ids, and the retry uses the id.

### Scopes and step-up

A grant holds the scopes the person ticked. When a client calls a tool whose
scope the grant lacks, Menara answers HTTP 403 with a `WWW-Authenticate`
challenge (`error="insufficient_scope"`) that asks for the token's current
scopes plus the missing ones; nothing is run. What happens next depends on the
client:

- **Claude Code and Claude connectors (claude.ai, Claude Desktop)** follow the
  challenge: they send the person back to the consent page with the wider
  scope list, and the call is retried once the person approves.
- **Other clients** may only show the error. Disconnect and connect again,
  approve the extra scope on the consent page, and call the tool again.
- **Cursor** reportedly lacks step-up support (see its forum), so use the
  reconnect route there. **Zed** is unverified: try the reconnect route if the
  call fails with a scope error.

Untick scopes you do not need; an agent that holds only `read` still sees
every tool its role allows and can ask for more when it needs it.

### Limits

Per person and client: 120 read calls and 20 write calls a minute. A call
that waits for an approval counts as a write when it asks and again when it
is repeated and runs, so an approved change costs two writes. Over the limit
the call gets HTTP 429 with `Retry-After`. Logs never contain tokens, tool
output or rows.

## Connecting a client

Clients register themselves through a Client ID Metadata Document (CIMD);
there is no dynamic client registration and nothing to set up per client on
the server. On first use the client opens Menara in the browser: sign in as
usual (password + authenticator, passkey or Microsoft), then approve. You can
untick every scope except `read`.

Account › Connected apps shows these steps with the instance's own URL, each
snippet ready to copy. `<name>` is the instance name, slugged (`menara` by
default). No client needs a token: each one opens the browser for the sign-in
and approval above.

- **Claude Code**: add the server at user scope, so it is there in every
  project, then sign in:

  ```sh
  claude mcp add --scope user --transport http <name> https://<your instance>/api/mcp
  claude mcp login <name>
  ```

  (`/mcp` inside a session does the same sign-in.)

- **Zed**: Settings › AI › MCP Servers › Add Server › Add Remote Server, and
  replace the template with the block below. Leave out `headers`: without an
  `Authorization` header Zed runs the OAuth flow. The same block also works
  under `context_servers` in `settings.json`.

  ```json
  { "<name>": { "url": "https://<your instance>/api/mcp" } }
  ```

- **claude.ai / Claude Desktop**: Customize › Connectors › + Add › Add custom
  connector, with the name `<name>` and the URL
  `https://<your instance>/api/mcp`. On Team and Enterprise plans an owner adds
  it first under Organization settings › Connectors; members then choose
  Connect.

## Behind an access proxy

If the instance sits behind an access proxy (Cloudflare Access, an SSO
gateway), agents must reach the machine-to-machine paths without a browser
sign-in. Let these through:

- `/api/mcp`
- `/.well-known/oauth-protected-resource*`
- `/.well-known/oauth-authorization-server*`
- `/api/auth/.well-known/oauth-authorization-server`
- `/api/auth/oauth2/token`
- `/api/auth/oauth2/revoke`
- `/api/auth/jwks`

Keep `/api/auth/oauth2/authorize` and the consent page behind the proxy: a
person opens those in a browser, signed in to the proxy already. The
authorization server sends the browser to `/oauth/consent`, which the app
serves as `/<locale>/oauth/consent` (for example `/en/oauth/consent`).

## Revoking access

- **Your own apps:** Account › Connected apps lists each app you approved, its
  scopes, when you approved it and when it was last used. **Revoke** ends it.
- **Anyone's apps:** admins see every grant in Admin › Instance › MCP and can
  revoke any of them.

A revoke deletes the grant, revokes the app's refresh tokens and deletes its
stored access tokens in one transaction. Access tokens are short-lived JWTs
(one hour), but the endpoint checks the grant on every call, so the app stops
at its very next request. Approving the app again makes a new grant: tokens
issued under the revoked one stay refused. Approving and revoking are recorded in the activity
log, and so is the instance switch.
