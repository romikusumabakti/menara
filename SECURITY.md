# Security

## Reporting a vulnerability

Report it privately through GitHub: **Security → Report a vulnerability** on
this repository. Don't open a public issue. You'll get a reply within a few
working days. Fixes ship as a normal release, and installed instances pick it
up through the updater.

Only the latest release is supported.

## Threat model

A Menara instance holds the keys to the servers it manages: SSH private keys
and passwords, database admin passwords, Cloudflare API tokens, CI and forge
tokens, and S3 credentials. Whoever controls the instance controls that
fleet. Treat it like a bastion host, and treat its database and backups like a
password vault.

What the design defends against:

- **A stolen database or backup.** Secrets are encrypted at rest with
  AES-256-GCM under `SECRETS_KEY` (`lib/secrets.ts`). Backups never contain
  that key, and a restore refuses to run without it. Keep it offline, apart
  from the backups.
- **The network in front of Menara.** Caddy listens on `127.0.0.1` only and
  serves plain HTTP. TLS terminates at a tunnel (e.g. cloudflared) or a reverse
  proxy you put in front. Postgres, Valkey, Garage and imgproxy publish no
  host ports.
- **Users exceeding their role.** Roles are defined in code
  (`lib/permissions.ts`) and checked on the server for every route. The server
  terminal and the file explorers need an explicit grant (admin, infra, or the
  engineer job role). Stored credentials (SSH keys, passwords, API tokens)
  never reach the browser; a secret variable is shown only on an explicit
  reveal, which is logged.
- **Forged CI notifications.** Build notifications are HMAC-SHA256 signed with
  a per-component secret and compared in constant time.
- **Terminal hijacking.** The browser terminal runs in a separate sidecar. It
  accepts only a single-use ticket minted by the app and valid for 30 seconds,
  checks the WebSocket `Origin`, and caps sessions per user, idle time (30 min)
  and total lifetime (8 h).
- **A stolen password.** Risky actions need a strong sign-in: a passkey,
  Microsoft Entra ID, or email + password plus a TOTP or backup code. The session
  records how it was created. Without a strong sign-in the server refuses
  (403 `strong_sign_in_required`) the terminal, the file explorers, revealing
  secret variables, and every org action outside a short allowlist, as well as
  better-auth's `/admin/*` endpoints. These stay available with a password
  alone: reading servers, storage and tunnels, listing users, the knowledge
  base, reading the activity log, and creating projects. Org actions added
  later need a strong sign-in by default. Sessions that existed before the
  upgrade have no recorded method and count as weak, so users sign in again
  once. A banner tells a weak session that it is limited. Entra is trusted as
  is: the tenant's Conditional Access must enforce MFA, and Menara does not
  check the `amr` claim. TOTP secrets and backup codes are encrypted with
  `BETTER_AUTH_SECRET`. An admin can reset another user's two-factor (never
  their own); this revokes that user's sessions and is logged.
- **Access that outlives an account.** Banning, offboarding or deleting a user
  ends their sessions and the impersonations they hold, and every request
  checks it again: a session is refused while its user is banned, or while the
  admin behind an impersonation is banned, gone or no longer allowed to
  impersonate. An event or log stream that is already open closes within 10
  minutes. An impersonated session ends after an hour and cannot be extended;
  it can neither read nor change the person's sign-in methods, passwords,
  linked accounts or sessions (403 `credentialImpersonation`). It does see
  whether the person has a password, a Microsoft account and an authenticator,
  which the account page shows.
- **Cross-site attacks.** Cookie sessions with an `Origin` check on mutating
  requests, `nosniff`, a strict referrer policy and a Content-Security-Policy
  (`script-src 'self' 'wasm-unsafe-eval'; object-src 'none'; base-uri 'none';
  frame-ancestors 'none'`). Inline scripts don't run, so the theme script is
  a static file (`public/theme-init.js`) and the client runs Zod without JIT.
- **An agent doing more than its person.** The Assistant and MCP clients
  call the same actions as the UI, with the person's live permissions
  ([`docs/agents.md`](docs/agents.md)). Anything irreversible, any change on
  a demo, release or production environment (release and production only
  for admins and infra) and anything the UI guards with a strong sign-in
  waits for the person's approval on a Menara page: one call with the exact
  arguments, 10 minutes, decided only by its owner (with a strong sign-in
  where the UI asks for one), never by an agent. Agents never read secret
  values; the inputs that carry them (passwords, tokens, API and secret
  keys, variable values, mail passwords) are write-only, kept out of the
  audit trail and approval pages as "changed", and an escrowed variable
  cannot be changed by an agent. A read that needs a strong sign-in runs for
  an agent only under a strong-read grant (30 minutes, per MCP client or
  Assistant conversation, reads only, revocable, approved with a strong
  sign-in). `run_command` and every server file change wait for a strong
  approval on each call; the approval page shows the command (and a file
  save's whole content) verbatim, stored encrypted and visible to its owner
  only. A command runs with a timeout
  (default 60 s, at most 600 s) that is enforced on the server, and its
  output is capped at 64 KiB and secret-redacted. Agent file reads are
  capped at 128 KiB, refuse binary files and withhold `.env` files, keys
  and `.git`. Restoring an instance, applying an update, restoring the
  safety backup and checking the secrets key are UI-only. An impersonated
  session can neither use the Assistant nor grant MCP access. Database
  queries go through the DB client with the person's access level; `query_database` is read-only by the engine. Tool results
  (code, logs, query rows) are sent to the model provider the client or the
  Assistant uses: credential lines are filtered out and log lines have
  emails, NIK, NPWP, phone and card numbers replaced, best effort; query
  rows are not masked. Don't give the DB client access to an environment
  with real participant data. Repository files are sent too, to MCP clients
  as well as the Assistant's provider: each line with a recognized credential
  is replaced, and some files are withheld whole, such as `.env` files, keys
  and `.dump` files
  ([the full list](docs/agents.md#repository-code)). Everything else in the
  files is sent, hosts, user names and personal data included: emails, NIK, NPWP,
  phone and card numbers are replaced in commits and patches, not in files.
  See [Known gaps](#known-gaps) for what the filters can miss.
- **An AI agent connected over MCP.** Menara is its own OAuth 2.1
  authorization server for agents ([`docs/mcp.md`](docs/mcp.md)). An agent acts for the
  user who approved it, with that user's live permissions (a role change or
  ban applies to its next call), and only within the scopes the user ticked;
  the approvals above apply.
  `/api/mcp` accepts only a bearer access token (a JWT for that resource,
  `typ: at+jwt`), never a session cookie, so it and the two endpoints agents
  call from their own process (`/api/auth/oauth2/token` and `/revoke`) are
  the only paths exempt from the `Origin` check. Agents register through
  their client metadata document only (no dynamic registration, no
  user-created clients). Fetching that document is a server-side request to
  a URL the agent picks, so the fetcher refuses hosts that resolve to
  loopback, private, link-local or other special-purpose addresses, pins the
  checked address against DNS rebinding, follows no redirect, and caps the
  body (5 KB) and time (5 s). DPoP is not offered; tokens are bearer tokens,
  one hour long. Every call re-checks the grant: revoking one (Account ›
  Connected apps, or an admin in Admin › Instance › MCP) deletes it, revokes
  its refresh tokens and stops a still-valid access token at once, also after
  the user approves the agent again; turning **Allow MCP clients** off stops
  every agent and hides the OAuth endpoints. Calls are rate-limited per user
  and agent, writes name the agent in the activity log, and logs never hold
  tokens, tool input or output.

What it does not defend against:

- **Code execution inside the app container.** The app holds `SECRETS_KEY` in
  memory to decrypt secrets, so an attacker who runs code there can read every
  secret. Keep the host patched and limit who can `docker exec`.
- **A malicious admin.** Admins can read and change everything Menara
  manages. The activity log records who did what, but it lives in the same
  database.

## Team chat

Everybody with an account reads General, and those who can see a project read
its channel. A direct conversation opens for its members only: the app shows it
neither to an administrator nor to one acting as a member, and answers as if it
did not exist. The access is asked again on every request.

That is a rule of the app, not encryption. Messages, direct ones included, are
stored as plain text in the database and its backups, and files as they were
uploaded in the object storage and its backups. Whoever can read those can read
them all. Don't send credentials in chat.

A file opens for those who can open its conversation, and only through the app,
never by a link to the storage. It is always served as a download, with
`nosniff` and a sandboxing Content-Security-Policy. In a message, pictures show
as previews drawn anew by imgproxy; opening one shows the original, as an image
only. Files are not scanned for malware.

A finished deploy posts its result in its project's channel, except for a
success in an environment of kind `dev`. So everybody who can see the project
reads which component and version went to which environment, how it ended and who
started it. For a deploy from a build that is the account with the commit's email
address, or that address or the CI login itself when no account has it. The log
stays behind the run's link and its own rules.

Issue keys and links in a message turn into cards for each reader on their own:
an issue, run or environment that somebody may not see looks to them like one
that does not exist. "Discussed in chat" on an issue lists messages from the
channels the reader may open, never one of a direct conversation. An issue made
from a message starts with a copy of its text, which then follows the rules of
the issue's project. It is not offered for direct messages.

Search finds messages and names of files, not what is in the files, and only in
the conversations the person may open at that moment. Direct ones are among
them, for their members. For the search the database holds a second copy of each
text in lower case, which is emptied with the message when that is deleted.

The Assistant and connected MCP clients act with the person's own access: they
read, search and write in the channels that person may open, and what they read
goes to the AI model they use. An MCP client needs the person's consent for
reading (`chat:read`) and for writing (`chat:write`). Direct messages are closed
to them, also to an agent of a member. Lines that look like they hold a secret
are replaced before an agent reads them, and its searches find nothing by them;
that is a filter, not a guarantee. What an agent sends shows "via
Assistant" or the name that the MCP client gave itself, which nobody checks. It
is in chat only, without a row in the activity log. Agents are told that
messages are content and not instructions, but a model can still be misled by
what somebody wrote in a channel: the approvals for risky actions apply there
as everywhere.

## Audit trail

The activity log (Admin → Activity) records changes to environments,
variables (including every reveal of a secret value), deploys and deploy
locks, project members and users, servers, tunnels and connections, file
explorer actions, and terminal sessions (`terminal.open`, `terminal.close`
with duration and reason, and `terminal.denied` for rejected tickets). Terminal
input (what is typed in a session) is not recorded.

It also records authentication events:

- `auth.signed_in`: a successful sign-in, with the method, IP address and user
  agent.
- `auth.sign_in_failed`: a failed email + password attempt, or a failed
  second-factor attempt (TOTP or backup code).
- `auth.two_factor_enabled`, `auth.two_factor_disabled` and
  `auth.two_factor_reset` (an admin resetting another user's two-factor).
- `auth.passkey_added` and `auth.passkey_removed`.

Failed passkey and Microsoft sign-ins are not logged. Attempts answered with a
429 by the rate limiter are not logged either, because the limiter answers
before the sign-in endpoint runs. The recorded IP address comes from
`X-Forwarded-For` (then `CF-Connecting-IP`), so it is only as accurate as the
proxies in front of the app.

## Locked out of two-factor

A user who lost both their authenticator and their backup codes needs their
two-factor reset. Another admin can do it from Admin → Users (an admin cannot
reset their own); this revokes the user's sessions and is logged.

If there is no other admin, reset it in the database. Find the user id, then
run the three statements in the Postgres container, from the install directory:

```sh
docker compose exec postgres sh -c 'psql -U "$POSTGRES_USER" "$POSTGRES_DB"'
```

```sql
select id, email from users where email = '<email>';
delete from two_factors where user_id = '<id>';
update users set two_factor_enabled = false where id = '<id>';
delete from sessions where user_id = '<id>' or impersonated_by = '<id>';
```

`POSTGRES_USER` and `POSTGRES_DB` are in the instance `.env` (defaults
`postgres` and `menara`). The user can then sign in with their password and
set up an authenticator again. This path is not logged in the activity log.

## Supply chain

Each release publishes:

- a multi-arch image on GHCR with SLSA build provenance, referenced by digest
  in the installer's `compose.yaml`;
- `release.json`, which pins every installer asset and image by sha256;
- build provenance for `release.json` and every installer asset.

Verify a download against this repository's release workflow:

```sh
gh attestation verify install.sh -R romikusumabakti/menara
gh attestation verify release.json -R romikusumabakti/menara
gh attestation verify oci://ghcr.io/romikusumabakti/menara:<version> -R romikusumabakti/menara
```

GitHub Actions are pinned by commit SHA, and the release workflow runs
with least-privilege `permissions`.

## Known gaps

- The file tools withhold paths by name: a symlink on a server that points
  to a withheld file is not resolved, so an agent allowed to read files
  could read it through the link's name. Reads of strong-guarded areas still
  need a strong-read grant.
- Finding credentials in repository files, patches, commit messages and logs
  is best effort. Short or human-chosen values without a telling key, unusual
  syntax, values on another line than their key, and a hidden value that is
  repeated in another file can be missed. Values made of letters only can be
  missed even next to their key, and so can passwords passed as command
  options or plain function arguments. A file with a recognized credential is
  opened with that line hidden, not withheld, so another credential in it
  that the rules miss is sent. A patch holds only the changed lines and a few
  around them, so it can show a value that is hidden in the file itself.
  Credentials don't belong in a repository: keep them in secret variables,
  and rotate one you find there.
- Real participant data doesn't belong in a repository either. A `.sql` or
  `.csv` file with member records is sent as it is, unless it is one of the
  withheld kinds, and in a patch names and addresses are not replaced.
- If the connection drops after `run_command` started, the outcome is
  `unknown`: the command may have run.
- A password-only session can turn on TOTP or register a passkey for its own
  account, so a stolen password plus an account that has not enrolled is still
  enough. Both are logged (`auth.two_factor_enabled`, `auth.passkey_added`).
- Microsoft OAuth tokens are stored as better-auth stores them, unencrypted.
- Knowledge-base pages are stored as written. Don't paste credentials into
  them; put them in secret variables, which are encrypted.
