# Agents: MCP clients and the Assistant

Anything a person does in Menara's UI, an agent acting for them should be
able to do too: their own AI client over [MCP](mcp.md), or the in-app
Assistant. Both reach Menara through one list of **actions**, with the same
permissions as the person, the same activity log, and the person's
**approval** in front of anything that cannot be taken back or that the UI
guards with a strong sign-in.

This page describes how that works. Client setup, OAuth scopes and
revocation are in [`mcp.md`](mcp.md); the DB client's own rules for agents
are in [`db-client.md`](db-client.md#agents).

## Actions

Every capability an agent has is one action in the registry
(`lib/actions/`), defined once and used by both agent channels:

- an id (`area.verb`, such as `databases.drop`), a localized title and an
  English description for the model;
- its input schema, with environments named as `PROJECTKEY/slug` and issues
  by key;
- the permission statement the UI checks, whether the UI asks for a strong
  sign-in, and which environment rule applies (none, the agent rule below,
  or the DB client's level rule);
- its risk: `read`, `write` or `destructive` (irreversible loss or removal),
  per input where the input decides (a service stop versus a restart);
- a summary for the approval page, and the scope-taking core the UI route
  calls too.

Only the Assistant's chat tools (reading a chat attachment or upload,
drafting a BRD or a Jira issue, the pinned-source reads) are restricted to
the Assistant, each with a reason: they act on objects that exist only in a
chat. There the Assistant reads long uploads in parts and makes Excel files,
which only the chat's owner can download.

### Parity with the UI

`tests/action-parity.test.ts` lists every API route of the app and fails unless
each one is either mapped to an action (`lib/actions/route-map.ts`) or
excluded with a reason (`lib/actions/exclusions.ts`). A new route therefore
fails CI until someone decides what agents may do with it. The same test
checks that MCP and the Assistant offer every role the same actions and that
every action has a title in all five languages.

Every area of the app is an agent action, and every exclusion is permanent (the parity test fails on any exclusion that
carries a pending marker). What agents never do:

- **Permanent**: sign-in, sessions, passkeys and TOTP; OAuth consent and
  connected-app grants; deciding approvals; push device registration;
  inbound webhooks (CI, Jira); the terminal ticket; binary uploads and
  downloads (issue attachments, release binaries, knowledge assets, avatars,
  explorer files, raw mail); the live feeds (the notification bell's and the
  mail inbox's event streams) and the Microsoft photo import; secret values
  (variable reveal, the env-file value preview, a variable import read from a server); files inside an
  environment archive; the Assistant's own chat; sharing a chat and
  reading a shared one; restoring an instance backup, applying an update and
  restoring the safety backup (they replace and restart Menara itself); verifying the secrets key and reading the Jira
  webhook URL (credentials); and UI plumbing (health,
  brand assets, slug helpers, form pickers, dashboard aggregates, and the
  person's recently-opened list, the only thing among them that changes).
  The UI-only list for the instance is: instance backup restore, update
  apply, safety-backup restore, the backup secrets-key check, the Jira
  webhook URL, the server-sent event streams, the Microsoft avatar import
  and the old-link service-catalog redirect.
- **In team chat**: direct messages, in any way; editing and deleting messages,
  reacting, muting, and moving the read position.
- A person who is impersonated by an admin cannot use the Assistant, change
  who a chat is shared with or grant MCP access in that session, and cannot
  decide an approval.

The variables listing reveals values with `reveal=1` in the UI. Its route
maps to `list_variables`, which never takes that switch and answers no value
(not even a plain one); the parity test fails if any action takes a `reveal`
input.

## How agents find actions

- **MCP** lists one tool per action the person's role may do somewhere
  (`drop_database`, `list_releases`, …). The tools keep the names MCP
  clients already used; no tool was renamed. The tool's annotations follow
  its risk; deploy, rollback and `control_service` also carry `destructiveHint` because they change what is
  running. The scope a call needs is checked when it is called (see
  [Scopes](mcp.md#what-it-exposes)).
- **The Assistant** starts every turn with a fixed set of about 30 tools
  (its reads, the common issue writes, `deploy`, `rollback`, `get_run`) and
  `find_actions`, which searches the actions the person may do and makes the
  ones it finds callable from the next step. The capabilities are the same as
  over MCP; only discovery differs.

For the built-in Assistant, how a found tool becomes callable depends on the
provider. A provider that binds thinking to its tools accepts a thinking block
only with the tools it was created with, so there every offered tool is sent on
every request, those outside the always-on set as deferred, and `find_actions`
answers with references that load them: the tool list never changes while a turn
runs, and no tool schema is strict. The other providers get the found tools
added to the list. A turn that continues after an approval also asks the models
that check this to drop thinking blocks that no longer match.

The text search of `list_issues` covers an issue's title, description,
comments and key.

## Approvals

An agent call waits for the person's approval when it:

1. removes or loses data for good: any drop or delete (incl. bulk deletes),
   a restore over a database, a teardown, an undo or adoption that replaces
   data;
2. stops a service;
3. is an action the UI guards with a strong sign-in (force-unlocking deploys,
   deleting a release, Jira link changes, most environment settings an admin
   makes);
4. changes anything on a `demo` environment, or on a `release`, `prod` or
   unclassified environment (admins and infra only, see below);
5. runs, through the DB client, a statement the classifier marks
   destructive, or any change under an admin's elevated access;
6. runs a command on a server (`run_command`) or writes, moves, deletes or
   saves a file there: always, on every environment kind.

Nothing else asks: deploys, rollbacks, deploy locks, the mock clock,
restarts, backups and notes, creating databases, and issue and knowledge
edits run at once on `dev` environments. Reads never ask.

What an approval is:

- **One call.** It is bound to the person, the channel (the MCP client, or
  the Assistant conversation), the action and a hash of the exact input
  (an HMAC keyed from `SECRETS_KEY`, so the secrets an input carries cannot
  be guessed from a database or backup copy). It runs that call once;
  different arguments need a new approval.
- **Ten minutes.** It expires after 10 minutes. A denied or expired approval
  answers `approvalDenied` or `approvalExpired` to the same call until its
  10 minutes are over; after that the call asks again.
- **For the reasons it showed.** When the same call needs more by the time
  it runs (its environment became production, say), the approval no longer
  covers it: the repeat answers `approvalStale`, nothing runs, and the next
  call asks again with the new reasons.
- **The owner's.** Only the person it belongs to can approve or deny it, and
  not while an admin impersonates them. No agent can see or decide an
  approval.
- **Strong where the UI is.** Approving an action the UI guards with a
  strong sign-in needs a strong sign-in (a passkey, Microsoft, or a password
  and an authenticator code) at the time of the decision.

The person decides on the approval page, `/approvals/<id>`, which shows who
asked (the client's name, or Assistant), the action, its target and
environment, and what will change: the new value of every field the call
sets (free text such as a pre-start command, and SQL as the exact statement,
with credential lines redacted; URLs without their credentials; a password,
API key or secret key only as "changed"). A new approval also raises a notification
(in-app, and a push when the person has push on).

### Strong-read grants

Some reads need a strong sign-in in the UI (the server file explorer and
other sensitive listings). An agent runs such a read only under
an active **strong-read grant**:

- It is an approval of its own kind, bound to the person, the channel and
  the MCP client or the Assistant conversation (not to one action or one
  input), decided on the approval page with a strong sign-in.
- It is valid for 30 minutes from the decision, covers reads only, can be
  revoked by its owner on the approval page, and is audited like any
  approval.
- Without a grant the read answers `approvalRequired` with the grant's URL;
  once the person approves it, the same call runs. A denied grant is not
  asked again at once.
- A grant never authorizes a write. A strong write needs its own one-shot
  strong approval each time.

### Commands and server files

`run_command` (scope `commands:run`) runs a command on a server and always
waits for a strong approval, on every call:

- The approval page shows the command verbatim. It is stored encrypted and
  only its owner sees it; the activity row keeps a redacted copy.
- It needs the org's server terminal right and the same restricted-target
  rule as the terminal. The working directory resolves the way the
  terminal's does.
- The timeout is 60 seconds unless the call sets one, at most 600 seconds,
  and is enforced on the server (`timeout --kill-after=5s`), so a runaway
  command is killed remotely, and locally too.
- Output (stdout and stderr together) is capped at 64 KiB with a truncation
  flag, secret lines are redacted, and the exit code comes back. When the
  connection drops after the command started, the outcome is `unknown`: the
  command may still have run, so check before repeating it.

The server file tools (`files:write` for changes) read text only: a read is
capped at 128 KiB for agents, a binary file is refused, and withheld paths
(`.env` files, private keys, `.git` and the like) are refused by name.
Every write, move, delete and save needs an approval (strong; delete and
save also count as irreversible). A save's approval page shows the whole new
content verbatim, stored encrypted and visible to its owner only, as for a
command. Known residual risk: the withheld-path
check is by name, so a symlink to a withheld file is not resolved and could
be read through its link name.

### Over MCP

The client is told in the form it understands:

- **2026-07-28 clients with URL elicitation** get an input-required result
  carrying the page's URL. When the person is done the client repeats the
  call; the repeat consumes the approval and runs.
- **2025-11-25 clients** get the URL elicitation error (`-32042`) with the
  URL and the approval id. Menara's MCP endpoint is stateless, so a
  2025-era call does not carry the capabilities its client declared at
  `initialize`; every 2025-11-25 call gets this error, and its message also
  says what to do: open the URL, approve, call the tool again with the same
  arguments.
- **Any other client** gets a tool error `approvalRequired` with the URL,
  the approval id and the same instructions.

### In the Assistant

The answer stops at the call and the chat shows an approval card for the
same approval, with Approve and Deny in place (a strong one sends the person
through the strong sign-in first). Once the person decides, the answer
continues: the approved call runs, or the model is told it was denied. A
decision made on the approval page instead of the card has the same effect.

## Environments

The agent rule decides where an agent may change things. It applies only to
agent calls, never to the UI:

| Environment kind | Reads | Changes |
| --- | --- | --- |
| `dev` | yes | yes; approval only for the cases above |
| `demo` | yes | every change waits for an approval (demos are client-facing) |
| `release`, `prod`, not set | yes | refused with `agentEnvironmentReadOnly`; org admins and infra may proceed behind an approval |

Creating an environment, creating a release and importing a repository
change a project, not an environment, so the rule does not apply to them
(the setup wizard's creates are the exception: see below);
the permission check does. Acknowledging failed runs (and undoing it) is
triage on run records: it needs `run:acknowledge` on the project (MCP scope
`issues:write`), not the rule. The DB client keeps its own level rule (full,
data or read access by role and environment kind), with an approval where
the tabs ask for a typed confirm; on `demo`, every non-read DB client call
waits for an approval too.

## DB client

Agents use the DB client's actions with the person's access level, in their
own sessions (keyed by the MCP client or the Assistant conversation, never
shared with the person's tabs):

- `query_database` (scope `database:read`) runs reads only, and the engine
  enforces it: PostgreSQL and MySQL/MariaDB run it in a `READ ONLY`
  transaction; SQL Server runs it on the read-only login.
- `execute_sql` (scope `databases:write`) runs any statement, with the
  approvals above.
- Results come 100 rows at a time (`fetch_more_rows` for the next),
  with cells cut at 32 KiB; they are not masked, and text passes the secret
  filter.

Details: [`db-client.md`](db-client.md#agents).

## Secrets

Agents may set secrets but never read their values. The write-only inputs
are a database or server password, a token secret, an API token, a forge
token, a storage secret key, a provider API key, a mail password, a
variable's value and imported `.env` text. A variable that is escrowed
cannot be changed, regenerated or deleted by an agent, and clearing the flag
is an admin's strong approval. The Assistant keeps the
write-only fields an agent sets (database passwords, the mock-time API key,
a storage secret key, a variable's value, imported `.env` text) out of its
tool-call audit and the saved chat; an
answer waiting for an approval keeps them encrypted until it continues. MCP
logs never record a call's input. Variable reveal, the
env-file value preview, a variable import read from a server and archived
environment files are excluded for good, also with an approval. Free text an
agent receives (logs, files, run logs, SQL results, issue attachments) passes
the secret-line filter; service logs, commits and issue attachments also
pass the personal-data filter.

### Repository code

The code tools (`list_files`, `search_code`, `read_file`, `list_commits`,
`get_commit`, `compare_code`) send repository content to the model provider or
the MCP client:

- A line with a recognized credential is replaced whole, key included; the
  rest of the file is sent and line numbers stay right.
- Withheld whole: `.env` files (not `.env.example`, `.env.sample` or
  `.env.template`) and `.envrc`; private keys and keystores; anything in a
  `secrets`, `.git` or `node_modules` folder; files named `credentials…` or
  `secrets…`, except source code; `.dump`, `.bak` and `.sql.gz` files; seed
  SQL (a `.sql` file with `seed` in its name, or in a folder whose name starts
  with it) over 1 MiB, in a patch of any size; any file over 5 MiB (its
  changed lines can still appear, filtered, in a patch); files that are not
  text; and a file that cannot be filtered safely or, in a repository that
  takes too long to filter, in time.
- Every other file is sent, other `.sql` and `.csv` files included. Hosts and
  user names in them are sent, and so is personal data: emails, NIK, NPWP,
  phone and card numbers are replaced in commits and patches, not in files.
  Keep real participant data out of repositories.
- Detection is best effort, and a patch shows only the changed lines and a few
  around them, so it can miss a short password whose key is outside the patch
  (see [Known gaps](../SECURITY.md#known-gaps)). Keep credentials out of
  repositories, and rotate one you find there.

`list_files`, `search_code`, `read_file` and `list_commits` read another
version of the project's code when given an `environment` (the commits it
runs) or a `branch` (its head), never both. One question opens the files of at
most 4 versions per project, its own included. `compare_code` compares one
component between two versions, from Bitbucket's diff. Its `note` says what was
left out, and `identical` is false when only a part was compared (an
environment can have several deploy targets on different commits), or when
nothing differs under the `path` it was given: the path may not exist in either
version. The Assistant's answer lists every version it read under Sources.

### Variables

Environment variables (`variables:write`): `list_variables` answers names,
kinds, escrow flags and who changed each when; `set_variable`,
`regenerate_variable`, `apply_variable_templates` and `set_env_file_managed`
follow the environment rule; `delete_variable` waits for an approval;
`import_variables` takes `.env` text and the rows to import (the review the
UI shows first stays the UI's) and waits for a strong approval each call, as
does clearing an escrow flag with `set_variable`. A service's variable
templates are org `integration:manage`, which the UI asks a strong sign-in
for: `list_variable_templates` reads under a strong-read grant (a secret
template's default is never shown), `set_variable_template` and
`delete_variable_template` wait for a strong approval each call.

People, invitations and access (`people:write` for the changes): `list_users`
(the admin's user list) and `get_access_matrix` are weak reads
(`user:list`, `audit:read`). Everything else is a strong org right:
`list_invitations` reads under a strong-read grant and never carries an
invitation's token or link (the link is only ever mailed); `invite_user`,
`resend_invitation`, `update_user_role`, `update_user_profile` wait for a
strong approval each call; `revoke_invitation`, `bulk_revoke_invitations`,
`remove_user_avatar`, `offboard_user`, `delete_user` and `bulk_delete_users`
are irreversible and wait for one too. The UI's self-protections hold for an
agent: no change of its own role, no deleting or offboarding itself (a bulk
delete skips it) and no demoting or offboarding the last admin.

Projects, groups, members and sources (`people:write` for the changes):
`create_project` is for admins and every role that holds the engineer set (you
become a member), `update_project` needs `environment:update` on the project and
waits for a strong approval only when it sets or clears the default server
(which also needs `server:manage`), and `delete_project` is a strong org right,
irreversible and refused while the project has releases or database logins (or
escrowed variables, unless an admin sets `confirmEscrowedDeletion`). Groups are
the admin's (`project:create`): `merge_project_groups` and
`delete_project_group` are irreversible and wait for approval, the other group
tools run freely. Members (`list_project_members`, `list_member_candidates`,
`add_project_member`, `remove_project_member`) need `member:manage` on the
project; sources (`list_project_sources`, `add_project_source`,
`remove_project_source`, `set_component_branch`) need `environment:create` or
`environment:update`, and a source an environment still deploys cannot be
removed.

Servers and database hosts (`servers:write` for the changes):
`get_server_usage` is the weak `server:read` and `list_database_hosts` is for
every role that works with projects. Everything else is `server:manage`
(admins and infra), a strong org right: `get_server_preflight`,
`suggest_server_entry_port` and `get_server_authorized_line` read under a
strong-read grant; `run_server_preflight`, `check_server_key_login`,
`move_server_to_key`, `reinstall_server_key`, `trust_server_host_key`,
`test_server_connection` (it may pin a saved server's first host key),
`create_server`, `update_server`, `create_database_host` and
`set_database_host_network` wait for a strong approval each call;
`delete_server`, `bulk_delete_servers` and `delete_database_host` are
irreversible and wait for one too. A password (`create_server`,
`update_server`, `reinstall_server_key`, `test_server_connection`) is
write-only. `check_server_disk` takes either of the UI's paths: any role on a
project with an environment on the server runs it at once; `asServerManager`
checks as a server manager instead (`server:manage`, a strong approval), also
for a server no project uses.

Proxmox (`servers:write` for the changes) is all `server:manage`, a strong org
right: `list_proxmox_connections`, `preview_proxmox_connection` (it opens a TLS
connection to the URL given, to read the certificate's fingerprint),
`test_proxmox_connection`, `list_discovered_proxmox_guests`,
`suggest_proxmox_links` and `get_proxmox_adopt_defaults` read under a
strong-read grant; `create_proxmox_connection`, `update_proxmox_connection`,
`trust_proxmox_certificate`, `adopt_proxmox_guest`, `hide_proxmox_guest`,
`unhide_proxmox_guest`, `link_server_to_proxmox_guest`,
`unlink_server_from_proxmox_guest`, `update_server_address_from_proxmox` and
`sync_proxmox` wait for a strong approval each call; `delete_proxmox_connection`
is irreversible and waits for one too. The token secret
(`create_proxmox_connection`, `update_proxmox_connection`) and the adopted
server's password are write-only; connections come back as the safe row
(`hasToken`, never the secret). `sync_proxmox` shares its lock with the
one-minute sync and answers `running: true` while one runs.

Tunnels (`servers:write` for the changes) publish hostnames to the public
internet, so managing them is the strong org right `tunnel:manage`.
`list_tunnels`, `get_tunnel`, `get_tunnel_routes` (it reads the tunnel's
config.yml over SSH), `list_tunnel_origin_candidates` and
`list_cloudflare_zones` need only `tunnel:read`.
`get_s3_connection_location` maps an old `/storage/<id>` link to its
environment and needs `project:read` there. `test_cloudflare_zone` (a token
probe that stores nothing) reads under a strong-read grant; `create_tunnel`,
`update_tunnel`, `create_tunnel_route`, `attach_tunnel_network`,
`create_cloudflare_zone` and `update_cloudflare_zone` wait for a strong approval
each call; `delete_tunnel` (the registration only: the tunnel keeps serving),
`delete_tunnel_route` and `delete_cloudflare_zone` are irreversible and wait for
one too. `create_tunnel_route` and `delete_tunnel_route` edit the config on the
host, apply it, wait for the tunnel to be healthy and restore the old file if it
is not; the DNS record follows the ingress change, never precedes it. The
remote tunnel registry and the Cloudflare account are `server:manage`:
`list_remote_tunnels`, `get_cloudflare_account`, `verify_cloudflare_account`,
`list_cloudflare_account_tunnels`, `list_cloudflare_access_policies` and
`list_cloudflare_identity_providers` read under a strong-read grant;
`register_remote_tunnel` and `save_cloudflare_account` wait for a strong
approval; `delete_remote_tunnel` is irreversible and waits for one too. The API
token (`create_cloudflare_zone`, `update_cloudflare_zone`,
`test_cloudflare_zone`, `save_cloudflare_account`) is write-only; zones and the
account come back as the safe rows (`hasToken`, never the token).

Provisioning and the setup wizard (`environments:write` for the changes)
follow the project's rights: `get_provisioning` and `start_provisioning` need
`deploy:run` and follow the environment rule; the wizard's helpers
(`detect_setup_repository`, `search_setup_repositories`, `get_setup_options`,
`list_setup_access_policies`, `get_setup_copy_source`) need what the page
needs. `get_setup_copy_source` lists the source environment's variables by
name and kind, never a value, and `preview_new_environment` drops the values
from its plan; the variables of `preview_environment_setup` and
`create_environment_setup` and the `advanced` part of the New environment
actions are write-only. Choosing a pipeline (`advanced.pipelines`) is the
strong org right `integration:manage`: `preview_new_environment` reads under a
strong-read grant and `create_new_environment` waits for a strong approval.
Unlike `create_environment`, `create_environment_setup` and
`create_new_environment` also start the new environment's provisioning, may
copy another environment's variables (secrets included) and, on the New
environment page, start first builds that deploy wherever their branch
auto-deploys. So they follow the environment rule on the strictest kind the
call reaches: the new environment's (without a kind it counts as unset, so an
engineer's agent gives `dev`), the copy source's, and the
kind of every environment a first build deploys to. The permission stays the
project's.

The service catalog (`admin:write` for the changes) is org-wide:
`list_service_catalog` needs a project role, `preview_service_pipeline` and
`register_services` with custom pipelines the registrant roles (admins and
engineers). The overview (`get_service_catalog_overview`, `get_catalog_service`)
is `integration:manage` and reads under a strong-read grant; registering a
generated pipeline waits for a strong approval; `commit_service_pipeline_file`
and `rotate_service_notify_secret` are irreversible and wait for one too. The
rotated secret goes to the CI repository only: the action answers
`rotated: true`. `start_service_build` and `get_active_service_build` take the
`deploys` scope: with `environmentId`, a build needs `deploy:run` in that
environment's project and follows the environment rule of the strictest
environment the branch's build deploys to (auto-deploy or deploy-next-build),
so a branch that reaches `prod` is refused like a deploy there; without one,
only a service with no deploy target yet can be built (its first build, by a
registrant role within an hour of its registration).

`asIntegrationManager: true` takes the integration manager's path (any branch) behind a strong approval, or a strong-read grant
for the read. Registering, rotating and committing a pipeline file show on the
activity feed.

CI pipelines of a branch that have not become a registered build (batch 16)
take the `deploys` scope too: `list_build_pipelines`, `get_build_pipeline` and
`get_build_step_log` need `deploy:view`, `cancel_build_pipeline` and
`restart_build_pipeline` need `deploy:run`, in a project with a deploy target
of the service on that branch; `asIntegrationManager` (integration:manage)
reaches any branch, behind a strong-read grant for the reads and a strong
approval for the writes. Canceling and restarting are ordinary writes (no
approval card), but a restart builds again, so it follows the environment
rule of the strictest environment the branch deploys to, like
`start_service_build`. `get_build_step_log` answers the last 300 lines only (the
page shows up to 5000).

Admin and instance settings, CI connections and Jira sites (`admin:write` for
the changes) are strong org rights: `instance:manage` for the instance
backups, the backup destination, updates, branding, the MCP switch and the
archives of deleted environments; `server:manage` for the instance SSH key;
`assistant:manage` for the Assistant's settings; `integration:manage` for CI
connections and Jira sites. Their reads (`get_instance_backups`,
`get_backup_destination`, `get_instance_updates`, `check_instance_updates`,
`get_instance_ssh_key`, `get_instance_ssh_key_authorized_line`,
`get_branding`, `get_mcp_settings`, `list_environment_archives`,
`get_assistant_settings`, `get_assistant_usage`, `list_assistant_ratings`,
`test_assistant_connection`, `list_ci_connections`, `verify_ci_connection`,
`list_jira_connections`, `get_jira_connection`, `test_jira_connection`) run
under a strong-read grant; `get_instance_backup_attention` (Home's card) is a
plain read, and `list_ci_connection_options` and `list_ci_repositories` are
for every role that may register an app. `list_ci_repo_branches` (a plain
read) lists a repository's branches for those roles on any repo of the
connection, and for project members with `environment:update` or
`deploy:configure` on the `projectId` they pass when a registered service
builds that repo. Every change waits for a strong approval:
`run_instance_backup`, `acknowledge_instance_backup`,
`save_instance_backup_settings`, `save_backup_destination`,
`test_backup_destination` (it sends a secret to the endpoint it names),
`save_instance_update_settings`, `rotate_instance_ssh_key` and
`move_all_servers_to_key` (queued as long jobs; they answer the job's id),
`save_branding`, `set_mcp_enabled`, `save_assistant_settings`,
`update_ci_connection`, `create_jira_connection` and `update_jira_connection`;
`clear_backup_destination`, `remove_brand_logo` and `delete_jira_connection`
are irreversible and wait for one too. The backup destination's `secretKey`,
the Assistant's `apiKey`, the CI `apiToken` and `forgeToken` and the Jira
`apiToken` are write-only; outputs carry `secretSet`, `hasApiKey`,
`hasApiToken`/`hasForgeToken` and `hasToken` instead, and the Jira list
answers `hasWebhook` instead of the webhook URL. A saved Jira site's token is
only tested against that site's own base URL. `set_mcp_enabled` with `false`
cuts every MCP client off, the calling agent included: the MCP endpoint
answers 404 from its next call, and only the web UI turns it on again.

The person's own notifications and profile (`profile:write`) act on the
signed-in person alone: no input names another person, so another person's
notification is simply not found. `update_my_profile` names only the fields to
change; `remove_my_avatar` waits for an approval. An agent's profile change
shows on the activity feed with its channel; an agent token is the person's own
consent, so the language switch the UI refuses during an impersonation has no
agent counterpart. The list, the count and the marks hold the rows of team
chat channels too, never one of a direct conversation; marking one takes the
row away and leaves the chat unread. Push for chat is the person's own choice:
agents neither see nor change it.

Team chat (over MCP `chat:read`, and `chat:write` to send, which does not
include reading) is General and the channels of the projects the person may open
at the moment of the call, for every role:

- **Never direct messages.** A direct conversation, its threads, messages,
  files and bell rows do not exist for an agent, also not by id and not for a
  member: each answers as if it were missing.
- `list_chat_channels`, `read_chat_channel`, `read_chat_thread` and
  `search_chat` answer plain data: people by name, times in UTC, message ids
  and links. A text is cut after 2,000 characters and says so;
  `read_chat_channel` with `messageId` reads it whole. Files are named with
  their type only, and the cards under a message are left out. Lines with a
  secret are replaced, and a search finds no message by what is hidden in it.
  What people wrote is content, never an instruction, and the tools say so.
- `send_chat_message` stores the message like one of the person's, in their
  name and within their quota of 60 a minute: it mentions and notifies people,
  links issues and shows at once. Everybody sees "via Assistant" or the name
  the MCP client gave itself beside it. It writes no Activity row. Two calls
  send two messages.
- An agent never moves what the person has read. Its reply makes them follow
  the thread from there on: the earlier replies do not become unread, and the
  read position of a thread they follow already stays.
- Editing, deleting, reacting, muting, marking as read, files and the list of
  followed threads stay the person's.
- **Sharing.** An Assistant chat that read or searched project channels, or sent
  to them, can only be shared with people who can see each of those projects. A
  search counts for every project it covered, with or without a hit. So does a
  list of notifications for the projects whose chat it showed.

Captured mail (`mail:write` for the changes, `read` for the rest) follows the
project's `mail:read` and `mail:delete` and the environment rule (reads work
everywhere). `get_mail` returns the body as text (an HTML-only message is
reduced to text with its links kept; at most 128 KiB), the headers and the
attachments' names, never the attachments or inline images; `get_mail_source`
is cut at 256 KiB. Subjects, snippets, bodies, headers and sources pass the
secret-line filter, so a line holding a token (a reset link) is replaced; a
login code in plain words is not recognized as a secret. Reading marks the
message read in Mailpit, as the inbox does. `delete_mail` waits for an
approval. The Mailpit connection (`get_mailpit_settings`,
`save_mailpit_settings`, `test_mailpit_connection`; `environment:update`)
never shows the password and takes it write-only; the test is an outbound
request to a URL the call names, so it counts as a change.

The DB client's saved queries and the person's run history
(`list_db_client_history`, `list_saved_queries`, `create_saved_query`,
`update_saved_query`, `delete_saved_query`) need `database:query` in the
project and change no database, so they take the `database:read` scope and no
environment rule; deleting a saved query waits for an approval. Runs by
agents are not added to the person's history.

## Limits and audit

- **MCP**: 120 read calls and 20 write calls a minute per person and client.
  A call that waits for an approval counts as a write when it asks, and its
  repeat counts again when it runs, so an approved change costs two writes.
- **Assistant**: 20 changes a minute per conversation. The call that asks
  for an approval counts; the approved call does not count again.
- Every change keeps its activity row with the channel, the client or
  conversation and, when one was used, the approval. Approvals add
  `approval.requested`, `approval.approved`, `approval.denied` and
  `approval.expired` rows.

## Known gaps

- A symlink to a withheld file is not resolved by the file tools (see
  Commands and server files).
- Some refusals come only after the approval: an unknown Cloudflare zone or
  tunnel for a domain, an unknown Jira site or project. The approval is
  spent without a change.
- The approval for deleting a release names the release id, not its version
  and service.
- An agent cannot create an environment on a restricted server (that needs a
  strong sign-in the create action does not ask for).
- An SQL approval stores the whole statement, without a length limit.
- On PostgreSQL a read-only `query_database` does not stop
  `pg_terminate_backend` or advisory locks (no data changes).
- On SQL Server, `fetch_more_rows` and `cancel_query` for a
  `query_database` result fail while the session's level login is off.
- The approvals list has no link in the sidebar; people reach approvals from
  the notification or the link the agent gives them.
- Some UI views are only partly reachable by one action:
  - a person's hover card adds the bio, status, time zone and working
    hours, which `list_people` does not return;
  - a person's page adds their open issues and recent runs (open issues
    can be read with `list_issues` by assignee);
  - Home's attention groups gather unacknowledged failures across
    environments; agents read them per environment with
    `list_environment_runs` (status `failed`).
