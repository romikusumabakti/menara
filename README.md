<h1><img src="docs/images/menara-icon.svg" alt="" width="40" height="40" align="top"> Menara</h1>

A self-hosted operations panel for teams that run the same products for many
clients, each with its own Dev, QA and UAT environments on its own servers.

One screen per client environment shows what is deployed there and how to roll
it back, what its services, variables and databases look like, what mail it
just sent, what time the application thinks it is, and which issues are open
against it.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/projects-dark.png">
  <img alt="Projects grouped by client, each with its Dev, QA and Demo environments" src="docs/images/projects-light.png">
</picture>

> **Status.** Menara was built for one team. There it replaced Jenkins as the
> deploy tool and runs their client environments every day. It has one
> maintainer and is shared in case it fits teams with the same shape. Expect
> rough edges outside that setup, and read [`SECURITY.md`](SECURITY.md) before
> you install it.

## Where it fits

Coolify, Dokploy and similar panels build your apps from source and decide how
they run. Menara takes over after that: your CI builds images or artifacts,
and Menara deploys them onto servers you already run. Two things set it
apart:

- **Mixed fleets.** Compose apps and legacy artifacts (a JAR run by a systemd
  unit, or a static site served by nginx) deploy from the same CI
  notification, with the same locks, health checks and rollback.
- **Testing date-driven systems.** Each environment can move its application
  clock forward or back through a small HTTP contract, so QA can test
  month-end, interest and expiry rules without waiting for the calendar.
  [`docs/time-mocking-api.md`](docs/time-mocking-api.md) describes the
  contract and how to implement it in your app.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/mock-time-dark.png">
  <img alt="Mock time for a QA environment, frozen at New Year" src="docs/images/mock-time-light.png">
</picture>

## Features

Work is organized as **projects**, each with **environments** (Dev, QA, Demo,
…).

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/home-dark.png">
  <img alt="Home with the question box, recent chats and what needs attention" src="docs/images/home-light.png">
</picture>

**Environments**

- A setup wizard that prepares the server, database and address, then deploys
  the first build. It can also start from a copy of another environment.
- Services with their logs and actions, variables (secrets encrypted at rest),
  and databases with backup, restore (keeping the previous version, with Undo,
  see [`docs/database-restore.md`](docs/database-restore.md)) and provisioning.
- A DB client to browse, edit and query an environment's databases with
  logins made only for it, read-only on release and production except for
  admin and infra (see [`docs/db-client.md`](docs/db-client.md)).
- Mail capture through Mailpit, mock time, and a history of everything done to
  the environment.

**Deploys and releases**

- Deploys triggered by build notifications from Woodpecker or Bitbucket, with
  deploy locks, health checks, rollback and a timeline per target. See
  [`docs/deploy.md`](docs/deploy.md).
- Tested JAR and static builds can be marked as releases and kept for
  download.

**Issues and knowledge**

- Issues with comments and milestones per project, with optional Jira sync
  and opt-in push back to Jira ([`docs/jira.md`](docs/jira.md)). They let
  testers see an environment's open problems next to its deploys. They are
  not meant to replace a full tracker.
- A knowledge base with revisions, per-role visibility and a Markdown import.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/issues-dark.png">
  <img alt="Issues in a project" src="docs/images/issues-light.png">
</picture>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/knowledge-dark.png">
  <img alt="A runbook in the knowledge base" src="docs/images/knowledge-light.png">
</picture>

**Assistant** (optional)

- Answers members' questions about the projects they can see. It reads the
  source at the commits an environment runs (or at the project's branches),
  issues, deploys and, through the DB client, the environment's database.
- Opens beside any page (Ctrl/⌘+J) and knows which issue, document, run,
  pipeline or service log is on screen.
- Does everything the person can do in the UI, as them (servers, files,
  commands, people and instance settings included; only restoring Menara
  itself and secret values stay UI-only): the same actions MCP clients get,
  with the person's approval before anything irreversible, on a demo,
  release or production environment, or guarded by a strong sign-in
  ([`docs/agents.md`](docs/agents.md)). Secret values are never shown to the
  model.
- Turns a conversation into a BRD section or a Jira issue draft.
- Shares a read-only copy of a chat, files included, with chosen people who
  may see what it touched; the owner can take it back at any time.
- Reads long uploads in parts, and makes Excel files to download, with rows
  copied from uploaded workbooks or written by it.
- Runs on Anthropic, OpenAI, Google or any OpenAI-compatible endpoint with
  your API key. Daily usage is metered per user against the prices you set.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/assistant-dark.png">
  <img alt="An Assistant answer about a failing import, with the code it read" src="docs/images/assistant-light.png">
</picture>

**Infrastructure**

- Servers with SSH key rollout, a browser terminal and a file explorer.
- S3 connections with a file browser, Cloudflare zones and tunnels, and CI
  connections.

**People and the instance**

- Job-based access roles, per-project membership, and a people directory with
  local time and working hours.
- Team chat: a General channel, one channel per project for those who can see
  it, and direct conversations of up to eight people, with threads, mentions,
  files, search and notifications. A project's channel tells how its deploys
  ended, issue keys and links show as cards, a message becomes an issue, and an
  issue lists where it was discussed. The Assistant and MCP clients read,
  search and write in the channels. Direct messages are closed to them, and in
  the app to administrators, but they are not end-to-end encrypted: see
  [Team chat](SECURITY.md#team-chat).
- An activity log, scheduled instance backups, branding, and self-update from
  GitHub Releases.

Sign-in uses email and password with an authenticator app, passkeys, or
Microsoft Entra ID ([`docs/microsoft-sign-in.md`](docs/microsoft-sign-in.md)).
The terminal, file explorers, secrets and admin settings require one of the
strong methods. The UI is available in English, Indonesian, Spanish, Chinese
and Arabic.

## Install

You need a Linux host with systemd (amd64 or arm64) and Docker Engine with
Compose 2.23.1 or later. On Debian and Ubuntu the installer adds Docker if
it's missing.

Download the installer, check that this repository's release workflow built
it, then run it:

```sh
curl -fsSLO https://github.com/romikusumabakti/menara/releases/latest/download/install.sh
gh attestation verify install.sh -R romikusumabakti/menara
sh install.sh --hostname app.example.com --dry-run   # prints every action
sh install.sh --hostname app.example.com
```

The installer checks every other asset against its sha256 in the release's
`release.json` and pins every image by digest. It then creates `/opt/<name>`
with `compose.yaml` and a `.env` (mode 0600) holding generated secrets,
installs a host updater unit (`menara-updater@<name>.path`) and starts the
stack.

| Flag | Purpose |
| ---- | ------- |
| `--channel stable\|beta`, `--version vX.Y.Z` | Which release to install |
| `--dir /opt/<name>`, `--http-port N` | Where the instance lives, and its local port |
| `--adopt <old .env>` | Take over a stack started from the repo-root `compose.yaml`, keeping its volumes |
| `--restore <backup> --secrets-key-file <file>` | Disaster recovery from a local or S3 backup |
| `--dry-run` | Check and print every action without changing anything |

For `--restore`, copy the run's `restoreArg` from `get_instance_backups`
(`GET /api/instance/backups`): an S3 backup needs its full key in the bucket,
including the destination's key prefix.

A backup holds the database and every stored file except release files. Files
are deleted by their database row; the bucket is never searched for files
without one. So give every instance its own bucket: an instance started from a
copy of another's database would delete the other's files with its own rows. And
if you put back only an older database, files stored since then stay in the
bucket, unused.

`sh install.sh --help` and the header of
[`ops/install/install.sh`](ops/install/install.sh) describe the full contract.

An install that ran under a previous product name moves over with
`--migrate-from`; see [Migrating an install from a previous product
name](docs/deploy.md#migrating-an-install-from-a-previous-product-name).

After the first start:

1. **Create the first admin** at `<url>/setup`.
2. **Store `SECRETS_KEY` offline.** Backups never contain it, and a restore
   needs it.
3. **Put TLS in front.** Caddy serves plain HTTP on `127.0.0.1` only, so
   Menara can't be reached until you add a tunnel (for example cloudflared)
   or a TLS-terminating reverse proxy. Don't expose that port directly, or
   passwords and session cookies travel in cleartext.

Admin › Instance handles updates, backups and branding from then on. The
updater migrates the database first and rolls the images back if the new
version fails to start.

### Stateful images and Postgres upgrades

Postgres, Valkey and Garage keep data on their volumes, and a newer version
may write files an older one can't read. So the updater never runs an older
stateful image on its volume. It records the highest `POSTGRES_IMAGE`,
`VALKEY_IMAGE` and `GARAGE_IMAGE` ever run in `.updater/stateful.env`, and a
rollback or a restore changes only the app (and `compose.yaml`), never those
three images. A release declares `minFrom` in `release.json`: an update from an
older version is refused. `minRestore` gates restores the same way; `minFrom`
gates updates only.

A release that raises the Postgres major moves the data by dump and restore:

1. The updater stops the app and terminal, then checks that the disk has room
   for a second cluster. If not, it refuses with `insufficientDisk` and starts
   the app again.
2. It takes a pre-update backup that stays on the host.
3. It makes the new major's empty cluster in its own `<major>/docker`
   directory in the volume, with a one-off container of the new image (the
   image's own startup refuses to while the old major's cluster is in the
   volume). The new Postgres then starts on it, and a database-only load
   fills it.
4. It then runs `migrate`, brings the stack up and waits for health.

Downtime is the backup plus the load. If anything fails, the updater rolls
back to the old major with its data untouched. The status says where it
failed: `postgresUpgradeFailed` when the new cluster could not be made, the
new Postgres did not start or the load failed, `migrateFailed`, `upFailed` or
`healthFailed` for the later steps. The old `<major>/docker` directory stays after a successful upgrade;
remove it by hand once you no longer need to roll back. Find the volume with
`docker volume ls` (it is `MENARA_VOLUME_POSTGRES` in `.env` on an adopted
install, else `<instance>_postgres`), list the majors in it, then remove the
old one:

```sh
docker run --rm -v <volume>:/v alpine ls /v
docker run --rm -v <volume>:/v alpine rm -rf /v/<old major>
```

Remove the old major, never the one the instance runs now (the tag of
`POSTGRES_IMAGE` in `.env`): that is the live database.

The new cluster is made in `<major>/docker.menara-init` and renamed to
`<major>/docker` only once complete, so a host that stops in the middle
leaves nothing the next attempt can't replace. If the new major's
`<major>/docker` holds files but no cluster (not made by the updater), every
retry fails (`postgresUpgradeFailed`, the log says it holds files but no
cluster) until you remove it. Use the same commands, but remove the **new**
major (the Postgres tag of the release you are updating to). After the
rollback, `.env` names the old major again: that one is the live database, so
never remove it.

The updater unit stops a run after `TimeoutStartSec=1h`
(`menara-updater@.service`), and that hour covers the backup and the load
too; a run cut off there rolls back (`interrupted`). For a big instance,
raise it with a drop-in, `systemctl edit menara-updater@<instance>.service`:

```ini
[Service]
TimeoutStartSec=3h
```

Admin › Updates can't tell a long run from a dead one: after 70 minutes it
shows a run that is still going as interrupted and accepts a new request.
That request waits until the run ends, and the run's own result then
replaces the interrupted status.

While an upgrade runs, `.updater/postgres-upgrade.pending` marks it. If the
host stops mid-upgrade, the updater's next run rolls it back and the status
shows the update as rolled back (interrupted). That includes a restore that
raised the major: restoring a backup from a newer release can raise the
Postgres major. That restore runs the same disk check (`insufficientDisk`), and
the new major is committed only once its data is loaded. A backup on S3 is
first copied to the host (`menara backup fetch`, by the running version with
the app and terminal stopped), because the new major's empty cluster has no
backup destination to read it from; the copy stays as a local backup until
local retention removes it. If the copy fails, the restore is refused
(`restoreNotFound` or `restoreChecksumMismatch`) and Menara starts again. If
the restore itself fails before the new major is committed, the updater goes
back to the old major's cluster, which still holds the database from before
the restore. The status is then `restoreFailed` with the safety backup, which
undoes what the restore may already have written to stored files.

Before the new Postgres first starts, with the marker written, the updater
removes the app and terminal containers rather than leaving them stopped:
Docker (and Podman with `podman-restart.service` enabled) starts a stopped
`restart: always` container again at boot, and it would serve the half-loaded
new cluster until the rollback, which recreates them. Their `docker logs` go
with them. A host that stops earlier (during the disk check, the backup or the
fetch) has nothing to roll back, and the restarted app runs on the unchanged
old cluster. One case stays down on purpose: power lost during a restore that
moves to a new major, after the restored data is committed and before the
containers start again. The status then reads `interrupted`; run
`docker compose up -d` in the install directory.

`app`, `migrate` and `terminal` set `init: true` so `TERM` stops one-off
containers. Docker has an init built in; Podman needs `catatonit` installed.

`--adopt` and `--migrate-from` refuse a volume written by another Postgres
major (root-level and `data/` layouts included). `--migrate-from` also refuses
a Valkey or Garage newer than the release pins.

## The `menara` CLI

The image puts the CLI on `PATH` as `menara`. On a server run it with
`docker exec <app container> menara <command>`. In a checkout use
`bun scripts/cli.ts <command>`.

```
menara migrate [--adopt]        Apply pending migrations
menara backup run [--trigger …] Back up the instance (S3 destination or local)
menara backup fetch <objectKey> Copy an S3 backup into the local backups dir
menara restore <objectKey>      Restore an instance backup (run by the updater)
menara seed demo [--print-passwords] [--force]
menara knowledge import <folder> --as <email> [--dry-run] [--update-visibility]
```

**`seed demo`** fills a beta or test instance with fictional data: five
projects with Dev/QA/Demo environments on placeholder `.invalid` servers, a
month of finished deploys, environment variables (plain, secret and
generated) with the services' variable templates, issues with descriptions,
comment threads,
milestones and QA test runs, a small knowledge base, a few finished Assistant
chats, staff who can't sign in, and one sign-in account per role with saved
issue views and notifications. With object storage configured (`S3_ENDPOINT`
and `S3_BUCKET`), it also stores sample files in the bucket (`issues/demo-*`,
`knowledge/demo-*`): attachments on about a third of the issues, and an image
embedded in a knowledge document; without it they are skipped. Running it
again adds only what is missing; it never changes or deletes what a person
edited.

**`knowledge import`** publishes every `*.md` file in a folder as a knowledge
document, written as the `--as` user (who needs `knowledge:manage`). Each file
starts with YAML front matter:

```yaml
---
collection: Team Guides
title: Deploy Flow
slug: deploy-flow     # recommended: identifies the document across runs
docType: runbook      # optional: doc (default), runbook, spec, requirement
visibleTo: [infra]    # optional: the collection's roles; [] = everyone
---
```

Documents are matched by slug, or by the title's slug with a warning when the
file has none. Unchanged files are skipped, changed ones get a new revision,
and links between the files become `/knowledge/<slug>` links. The whole
folder is checked before anything is written, so a single bad file (an
unknown role, say) stops the run. `menara knowledge --help` has the details.

The CLI reads the folder from inside the app container, so copy it in first:

```sh
docker compose -f /opt/<name>/compose.yaml cp ./guides app:/tmp/kb
docker compose -f /opt/<name>/compose.yaml exec app \
  menara knowledge import /tmp/kb --as you@example.com --dry-run
```

If the plan looks right, run it again without `--dry-run`.

## Documentation

- [`docs/deploy.md`](docs/deploy.md): deploys, locks, health checks, rollback,
  and what CI has to send
- [`docs/database-restore.md`](docs/database-restore.md): how a restore keeps
  the previous version, Undo, disk needs and the restore errors
- [`docs/db-client.md`](docs/db-client.md): DB client access levels, logins,
  typed confirm, sessions, audit, limits and errors
- [`docs/time-mocking-api.md`](docs/time-mocking-api.md): the clock contract
  and how to implement it
- [`docs/jira.md`](docs/jira.md): Jira sync
- [`docs/microsoft-sign-in.md`](docs/microsoft-sign-in.md): Entra ID sign-in
- [`docs/agents.md`](docs/agents.md): what MCP clients and the Assistant can
  do, approvals, the environment rule for agents and the known gaps
- [`docs/mcp.md`](docs/mcp.md): the MCP server, its scopes, client setup and
  revocation
- [`SECURITY.md`](SECURITY.md): threat model, audit trail, supply chain, known
  gaps

## Development

Menara runs on Bun, with a Vite + React SPA, a Hono API, PostgreSQL through
Drizzle, and BullMQ on Valkey. [`CONTRIBUTING.md`](CONTRIBUTING.md) covers
local setup, the stack, tests, migrations and releases.

## License

[MIT](LICENSE)
