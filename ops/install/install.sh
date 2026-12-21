#!/bin/sh
# menara installer, for Linux hosts with systemd (amd64, arm64). Docker
# Engine with Compose v2 must be installed first, except on Debian/Ubuntu,
# where the installer adds it.
#
#   curl -fsSL https://github.com/romikusumabakti/menara/releases/latest/download/install.sh | sh -s -- [flags]
#   sh install.sh [--version vX.Y.Z] [--channel stable|beta] [--dir /opt/<name>]
#                 [--hostname <host>] [--http-port N] [--dry-run]
#                 [--adopt <old .env>]
#                 [--restore <backup folder | local:<instance>/<name>/ | s3://<key>/>
#                  --secrets-key-file <file> --hostname <host> [--s3-env-file <file>]]
#                 [--migrate-from <old dir> --legacy-name <name>]
#   sh install.sh --cleanup-legacy <old dir> --legacy-name <name> [--yes] [--dry-run]
#
# One instance per dir, /opt/<name>: <name> is its compose project and its
# updater unit, menara-updater@<name>.path. In order: Docker (from Docker's
# apt repository when missing, on Debian/Ubuntu only; Compose 2.23.1 or
# later), the dir,
# compose.yaml, .env (0600, generated secrets), the updater (its own copy in
# <dir>/.updater, 0700 root), then `docker compose up -d --wait`.
#
# --adopt   takes over an existing stack (the repo-root compose.yaml layout):
#           copies its settings from the old .env, keeps its volumes
#           (MENARA_VOLUME_*) and its Caddy port (80 unless the old .env
#           says otherwise), and records the baseline migration as applied
#           (`menara migrate --adopt`) before the first start. Stop the old
#           stack first (`docker compose down`, without -v).
# --restore installs the backup's version and restores it before the first
#           start (disaster recovery): a backup folder on this host (with
#           manifest.json), or s3://<key>/ (the full key in the bucket,
#           including the destination's key prefix: restoreArg in
#           get_instance_backups) with the bucket and keys in
#           --s3-env-file (0600: MENARA_RESTORE_S3_ENDPOINT, _REGION,
#           _BUCKET, _ACCESS_KEY_ID, _SECRET_ACCESS_KEY, _FORCE_PATH_STYLE).
#           The SECRETS_KEY it was taken with is read from --secrets-key-file.
# --migrate-from moves an install of this product under its previous name
#           (--legacy-name, e.g. keys <NAME>_*) into --dir: refuses while its
#           deploys or queues are busy, stops it, copies its volumes and
#           backups/, writes .env with the keys renamed, starts. On failure
#           the old stack is started again; nothing old is changed.
# --cleanup-legacy removes a migrated install's old dir, updater units,
#           volumes and images (only objects named after <name>), after you
#           type yes (or --yes), never while the old stack runs.
# --dry-run checks and prints every action without changing anything.
#
# Secrets are never printed or passed as arguments: only key names are shown.
set -eu

REPO=romikusumabakti/menara
RELEASE_BASE=https://github.com/$REPO/releases/download
API=https://api.github.com/repos/$REPO
APP_UID=1001
APP_GID=1001
UNIT_DIR=/etc/systemd/system
WAIT_TIMEOUT=300
HEALTH_ATTEMPTS=20
HEALTH_INTERVAL=3

VERSION_RE='[0-9]+\.[0-9]+\.[0-9]+(-beta\.[0-9]+)?'
IMAGE_RE='[a-z0-9./_-]+(:[A-Za-z0-9._-]+)?@sha256:[a-f0-9]{64}'
OBJECT_KEY_RE='[A-Za-z0-9_][A-Za-z0-9._/-]*'
NAME_RE='[a-z0-9][a-z0-9_-]{0,62}'
HOST_RE='[A-Za-z0-9.-]{1,253}'
# .env key -> release.json images key. MENARA_VERSION is pinned with them.
IMAGE_KEYS='MENARA_IMAGE:app POSTGRES_IMAGE:postgres VALKEY_IMAGE:valkey GARAGE_IMAGE:garage IMGPROXY_IMAGE:imgproxy CADDY_IMAGE:caddy'
ASSETS='compose.yaml env.example update.sh menara-updater@.path menara-updater@.service'
# MENARA_VOLUME_* suffix -> the volume name in the repo-root compose.yaml,
# the stack --adopt replaces.
ADOPT_VOLUMES='POSTGRES:menara_postgres_data VALKEY:menara_valkey_data GARAGE_META:menara_garage_meta GARAGE_DATA:menara_garage_data CADDY_DATA:menara_caddy_data CADDY_CONFIG:menara_caddy_config'
# Copied from the old .env when present, as the exact lines compose parsed.
ADOPT_KEYS='POSTGRES_USER POSTGRES_PASSWORD POSTGRES_DB DATABASE_URL BETTER_AUTH_URL BETTER_AUTH_SECRET SECRETS_KEY MICROSOFT_CLIENT_ID MICROSOFT_TENANT_ID MICROSOFT_CLIENT_SECRET RESEND_API_KEY EMAIL_FROM BRAND ACCESS_DEFAULT_POLICY_NAME APP_NAME COMPANY_NAME ALLOWED_EMAIL_DOMAIN APP_TIMEZONE DEPLOY_REGISTRY DEPLOY_REGISTRY_USERNAME DEPLOY_REGISTRY_PASSWORD DEPLOY_REGISTRY_SCHEME S3_BUCKET S3_REGION S3_ACCESS_KEY S3_SECRET_KEY GARAGE_RPC_SECRET GARAGE_ADMIN_TOKEN IMGPROXY_KEY IMGPROXY_SALT'
ADOPT_REQUIRED='POSTGRES_PASSWORD DATABASE_URL BETTER_AUTH_SECRET SECRETS_KEY'
# The old stack's Caddy port (repo-root compose.yaml publishes 127.0.0.1:80).
ADOPT_DEFAULT_PORT=80
# compose.yaml's volumes (<name>_<suffix> outside adopt mode).
INSTANCE_VOLUMES='postgres valkey garage_meta garage_data caddy_data caddy_config assistant_cache'
# --migrate-from: the BullMQ queues, menara-<suffix> in lib/queue.ts
# (TASKS_QUEUE) and lib/assistant/queue.ts (ASSISTANT_QUEUE); the old
# install's are <legacy name>-<suffix>.
LEGACY_QUEUES='tasks assistant'
LEGACY_NAME_RE='[a-z][a-z0-9-]{0,62}'
VOLUME_RE='[A-Za-z0-9][A-Za-z0-9_.-]{0,127}'
# Jobs not yet done in the queues named as arguments, in the valkey
# container: waiting, running, paused, prioritized, waiting for children,
# and delayed ones except a job scheduler's next run (repeat:<id>:<ms>),
# which the new workers schedule again at boot. valkey-cli prints an empty
# line for an empty set when not on a tty, so only non-empty lines count.
# shellcheck disable=SC2016
QUEUE_JOBS='n=0
for q in "$@"; do
  for k in active wait paused; do n=$((n + $(valkey-cli LLEN "bull:$q:$k"))); done
  for k in prioritized waiting-children; do n=$((n + $(valkey-cli ZCARD "bull:$q:$k"))); done
  n=$((n + $(valkey-cli ZRANGE "bull:$q:delayed" 0 -1 | grep -v "^repeat:" | grep -c .)))
done
echo "$n"'
# KiB used under /from (every old volume mounted there) and KiB free on the
# volumes' filesystem, where the copies go.
# shellcheck disable=SC2016
VOLUME_SPACE='printf "%s %s\n" "$(du -sk /from | cut -f1)" "$(df -Pk /from/postgres | awk "NR == 2 { print \$4 }")"'
# The Postgres clusters in a volume mounted at /v (postgres's
# /var/lib/postgresql): each entry holding <major>/docker/PG_VERSION, one per
# line; the pre-18 layout's data/PG_VERSION as "data <its content>", and a
# cluster at the volume's top (a stack that mounted it at
# /var/lib/postgresql/data) as "root <its content>".
# shellcheck disable=SC2016
PG_DIRS='cd /v || exit 1
for d in *; do
  if [ -f "$d/docker/PG_VERSION" ]; then printf "%s\n" "$d"; fi
done
if [ -f data/PG_VERSION ]; then printf "data %s\n" "$(head -n 1 data/PG_VERSION)"; fi
if [ -f PG_VERSION ]; then printf "root %s\n" "$(head -n 1 PG_VERSION)"; fi'
# psql in the postgres container as role $1, the SQL $2 on its stdin (so
# psql variables work and a secret is never an argument), over the local
# socket on the maintenance database.
# shellcheck disable=SC2016
PSQL_AS='printf "%s\n" "$2" | psql -X -q -v ON_ERROR_STOP=1 -U "$1" -d postgres'
# compose.yaml uses configs.content, added in Compose 2.23.1.
MIN_COMPOSE=2.23.1
# Where to get Docker Engine and its Compose plugin for each distribution.
DOCKER_DOCS=https://docs.docker.com/engine/install/
# Release assets checked against their sha256 in release.json.
RELEASE_ASSETS='compose.yaml update.sh'
RESTORE_S3_KEYS='MENARA_RESTORE_S3_ENDPOINT MENARA_RESTORE_S3_REGION MENARA_RESTORE_S3_BUCKET MENARA_RESTORE_S3_ACCESS_KEY_ID MENARA_RESTORE_S3_SECRET_ACCESS_KEY MENARA_RESTORE_S3_FORCE_PATH_STYLE'
# sha256 of an empty body: S3 signs GET requests with it.
EMPTY_SHA256=e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855
NL='
'

usage() {
  sed -n '2,44s/^# \{0,1\}//p' "$0" 2>/dev/null || true
  exit "${1:-1}"
}

die() {
  printf 'install.sh: %s\n' "$1" >&2
  exit 1
}

say() { printf '%s\n' "$*"; }
step() { printf '\n==> %s\n' "$1"; }

log() {
  printf '%s\n' "$1" >>"$log_file"
  printf '%s\n' "$1" >&2
}

# A host-changing command: printed, and run unless --dry-run, with stdin
# closed (under `curl | sh` stdin is this script). Never pass a secret as an
# argument.
run() {
  printf '+ %s\n' "$*"
  if [ "$dry_run" = 0 ]; then
    changed=1
    "$@" </dev/null
  fi
}

compose() { run docker compose -f "$dir/compose.yaml" "$@"; }

# The whole value is one line matching the ERE.
matches() {
  case $1 in *"$NL"*) return 1 ;; esac
  printf '%s\n' "$1" | grep -Eqx -- "$2"
}

# The last KEY= line of an env file, as is.
env_line() { grep -E "^$1=" "$2" | tail -n 1; }

env_value() { # <key> <file>
  v=$(env_line "$1" "$2")
  v=${v#*=}
  case $v in
    \"*\") v=${v#\"}; v=${v%\"} ;;
    \'*\') v=${v#\'}; v=${v%\'} ;;
  esac
  printf '%s' "$v"
}

# The next three are update.sh's, verbatim (tests/install checks it): the
# installer accepts release.json and health exactly as the updater does.
one_line_json() { # <file> <max bytes>
  [ "$(wc -c <"$1" | tr -d ' ')" -le "$2" ] &&
    [ "$(wc -l <"$1" | tr -d ' ')" -le 1 ] &&
    ! grep -qF "\\" "$1"
}

json_str() { # <key> <file>
  awk -v k="\"$1\":\"" '
    { s = $0; while ((i = index(s, k)) > 0) { n++; s = substr(s, i + length(k)); if (n == 1) v = s } }
    END { j = index(v, "\""); if (n != 1 || j == 0) exit 1; print substr(v, 1, j - 1) }' "$2"
}

healthy() { # <expected version>
  i=0
  while [ "$i" -lt "$HEALTH_ATTEMPTS" ]; do
    i=$((i + 1))
    http=$(curl -sS --max-time 10 -H "Host: $host" -o "$work/health" -w '%{http_code}' \
      "http://127.0.0.1:$http_port/api/health" 2>>"$log_file") || http=000
    if [ "$http" = 200 ] && one_line_json "$work/health" 4096 &&
      grep -qF '"ok":true' "$work/health" &&
      [ "$(json_str version "$work/health")" = "$1" ]; then
      log "health: ok, version $1"
      return 0
    fi
    if [ "$i" -lt "$HEALTH_ATTEMPTS" ]; then sleep "$HEALTH_INTERVAL"; fi
  done
  log "health: no healthy response with version $1 (last HTTP $http)"
  return 1
}

# The next four are update.sh's, verbatim (tests/install checks it): stateful
# pins are compared as the updater compares them.
pin_tag() { # <pin>
  pt=${1%%@*}
  case $pt in *:*) printf '%s\n' "${pt##*:}" ;; *) return 1 ;; esac
}

tag_version() { # <pin>
  tv=$(pin_tag "$1") || return 1
  tv=$(printf '%s\n' "${tv#v}" | sed -n 's/^\([0-9][0-9]*\(\.[0-9][0-9]*\)*\).*/\1/p')
  [ -n "$tv" ] || return 1
  printf '%s\n' "$tv"
}

tag_cmp() { # <a> <b>
  awk -v a="$1" -v b="$2" '
    function num(x, y) {
      x = "" x; y = "" y; sub(/^0+/, "", x); sub(/^0+/, "", y)
      if (length(x) != length(y)) return length(x) < length(y) ? -1 : 1
      return x < y ? -1 : (x > y ? 1 : 0)
    }
    BEGIN {
      n = split(a, p, "."); m = split(b, q, ".")
      for (i = 1; i <= (n > m ? n : m); i++) if ((c = num(p[i], q[i])) != 0) { print c; exit }
      print 0
    }'
}

pg_major() { # <pin>
  pm=$(tag_version "$1") || return 1
  printf '%s\n' "${pm%%.*}"
}

fetch() { # <url> <file>
  curl -fsSL --proto '=https' --proto-redir '=https' --max-time 120 -o "$2" "$1" </dev/null
}

hex() { openssl rand -hex "$1"; }
b64() { openssl rand -base64 32; }

# A docker.io or podman-docker package (Debian/Ubuntu only: dpkg): Docker's
# packages conflict with it.
distro_docker() {
  for pkg in docker.io podman-docker; do
    if dpkg-query -W -f='${Status}' "$pkg" 2>/dev/null | grep -q 'ok installed'; then
      printf '%s' "$pkg"
      return 0
    fi
  done
  return 1
}

# 0 when the volume exists, 1 when Docker says it does not; any other answer
# (the daemon is down) stops the install rather than count as "absent".
volume_exists() { # <volume>
  if err=$(docker volume inspect "$1" 2>&1 >/dev/null </dev/null); then return 0; fi
  case $err in
    *"no such volume"* | *"No such volume"*) return 1 ;;
  esac
  die "cannot check Docker volume $1 (is the Docker daemon running?): $err"
}

# The x.y.z of `docker compose version`, or nothing.
compose_version() {
  docker compose version 2>/dev/null </dev/null | head -n 1 |
    sed -n 's/^[^0-9]*\([0-9][0-9]*\.[0-9][0-9]*\.[0-9][0-9]*\).*/\1/p'
}

# <a> is x.y.z at least <b>.
version_at_least() { # <a> <b>
  awk -v a="$1" -v b="$2" 'BEGIN {
    split(a, p, "."); split(b, q, ".")
    for (i = 1; i <= 3; i++) if (p[i] + 0 != q[i] + 0) exit !(p[i] + 0 > q[i] + 0)
    exit 0
  }'
}

require_compose() {
  v=$(compose_version)
  if [ -z "$v" ] || ! version_at_least "$v" "$MIN_COMPOSE"; then
    die "Docker Compose ${v:-of unknown version} is too old: compose.yaml needs $MIN_COMPOSE or later (configs.content). Update docker-compose-plugin from Docker's repository ($DOCKER_DOCS), then run install.sh again"
  fi
}

# The docker command must be Docker Engine, and its daemon running.
require_engine() {
  engine=$(docker version 2>&1 </dev/null || :)
  if docker info >/dev/null 2>&1 </dev/null; then running=1; else running=0; fi
  # Only the component name: docker info's Name (the hostname) may say podman.
  case $engine in
    *"Podman Engine"*) die "docker here is Podman (podman-docker or a podman wrapper): Docker Engine is required, podman is not supported. Install Docker Engine ($DOCKER_DOCS), then run install.sh again" ;;
  esac
  if [ "$running" = 0 ]; then
    host_problem "the Docker Engine daemon is not running: start docker.service (systemctl enable --now docker.service), then run install.sh again"
  fi
}

# SELinux in enforcing mode: getenforce, else selinuxfs (no getenforce, or
# it failed).
selinux_enforcing() {
  if command -v getenforce >/dev/null 2>&1 && mode=$(getenforce 2>/dev/null </dev/null); then
    [ "$mode" = Enforcing ]
    return
  fi
  [ "$(cat "$sysroot/sys/fs/selinux/enforce" 2>/dev/null)" = 1 ]
}

# After a failure once the host was changed: how to get back. `down -v` only
# when every volume of this instance is one this run created.
way_back() {
  printf '\ninstall.sh failed after changing the host. ' >&2
  if [ -n "$cleanup" ]; then
    printf '%s\n' "The cleanup stopped part way: run install.sh --cleanup-legacy again to remove the rest (the old dir goes last)." >&2
  elif [ -n "$migrate_from" ]; then
    if [ "$old_stopped" = 1 ]; then
      printf '%s\n' "The old stack was started again from $migrate_from." >&2
    else
      printf '%s\n' "The old stack in $migrate_from was never stopped." >&2
    fi
    printf '%s\n' "Its dir, .env, updater units and volumes were never changed. This run's $dir and ${name}_* volumes are kept to look at; to try again, remove them first:" \
      "  docker compose -f $dir/compose.yaml down        (without -v), then docker volume rm the ${name}_* volumes" \
      "  rm -rf $dir, then run install.sh --migrate-from again." >&2
  elif [ -n "$adopt" ]; then
    printf '%s\n' "The old stack's volumes were reused in place, never copied or removed. To go back:" \
      "  docker compose -f $dir/compose.yaml down        (without -v: keeps the volumes)" \
      "  then start the old stack from its own dir again (docker compose up -d there)." \
      "migrate --adopt only records the baseline in drizzle.__drizzle_migrations; later migrations are expand-only, so the old version runs on them." >&2
  elif [ -n "$preexisting" ]; then
    printf '%s\n' "No other instance was touched. These volumes existed before install.sh and are kept:$preexisting" \
      "To start over:" \
      "  docker compose -f $dir/compose.yaml down        (without -v: keeps those volumes)" \
      "  docker volume rm <the other ${name}_* volumes>  (only the ones this run created)" \
      "  rm -rf $dir, then run install.sh again." >&2
  else
    printf '%s\n' "No other instance was touched. To start over:" \
      "  docker compose -f $dir/compose.yaml down -v     (removes this instance's containers and the volumes this run created)" \
      "  rm -rf $dir, then run install.sh again." >&2
  fi
}

# --migrate-from failed: stop the new stack, give the old one back the
# updater units this run disabled and start it again if this run stopped
# it. Nothing old was changed, so that is all.
# shellcheck disable=SC2317,SC2329 # invoked by on_exit
roll_back() {
  printf '\n==> Rolling back to the old stack\n'
  if [ -f "$dir/compose.yaml" ]; then compose down || :; fi
  run systemctl disable --now "menara-updater@$name.path" "menara-updater@$name.service" || :
  if [ "$old_units_off" = 1 ]; then
    for unit in $old_units; do
      case $unit in
        *.path) run systemctl enable --now "$unit" || : ;;
        # Never --now: that would run the old updater at once.
        *) run systemctl enable "$unit" || : ;;
      esac
    done
  fi
  [ "$old_stopped" = 1 ] || return 0
  run docker compose -f "$old_dir/compose.yaml" up -d || :
}

# shellcheck disable=SC2317,SC2329 # invoked by the EXIT trap (SC2317 before 0.11)
on_exit() {
  status=$?
  if [ "$status" -ne 0 ] && [ "$changed" = 1 ]; then
    if [ -n "$migrate_from" ]; then roll_back; fi
    way_back
  fi
  if [ -n "$work" ]; then rm -rf "$work"; fi
}

# The name holds the legacy name as a whole word (no letter or digit next
# to it), like lib/legacy.ts legacyPattern.
legacy_named() { printf '%s\n' "$1" | grep -Eqi "(^|[^a-z0-9])$legacy([^a-z0-9]|$)"; }

# The old install in $old_dir: its .env, compose project, updater units
# (enabled ones in old_units) and volumes (old_volumes, <suffix>:<volume>,
# from <UPPER>_VOLUME_* else <project>_<suffix>).
read_old() {
  old_env=$old_dir/.env
  if [ ! -f "$old_env" ] || [ ! -r "$old_env" ]; then
    die "$old_env not found: the old install's .env says where its data is"
  fi
  [ -f "$old_dir/compose.yaml" ] || die "$old_dir/compose.yaml not found"
  old_upper=$(printf '%s' "$legacy" | tr 'a-z-' 'A-Z_')
  old_instance=${old_dir##*/}
  old_project=$(env_value COMPOSE_PROJECT_NAME "$old_env")
  old_project=${old_project:-$old_instance}
  matches "$old_project" "$NAME_RE" || die "COMPOSE_PROJECT_NAME in $old_env is not a usable name"
  old_volumes=
  for suffix in $INSTANCE_VOLUMES; do
    v=$(env_value "${old_upper}_VOLUME_$(printf '%s' "$suffix" | tr '[:lower:]' '[:upper:]')" "$old_env")
    v=${v:-${old_project}_$suffix}
    matches "$v" "$VOLUME_RE" || die "the old $suffix volume name in $old_env is not usable"
    old_volumes="$old_volumes $suffix:$v"
  done
  old_units=
  for unit in "$legacy-updater@$old_instance.path" "$legacy-updater@$old_instance.service"; do
    if [ -L "$sysroot$UNIT_DIR/multi-user.target.wants/$unit" ]; then old_units="$old_units $unit"; fi
  done
}

# A setting of the old install: its .env, else its compose.yaml's default.
old_setting() { # <key>
  v=$(env_value "$1" "$old_env")
  if [ -z "$v" ]; then
    v=$(sed -n "s/^ *$1: \${$1:-\([^}]*\)}.*/\1/p" "$old_dir/compose.yaml" | head -n 1)
  fi
  printf '%s' "$v"
}

# The new .env's lines from the old one (after the lines install.sh writes
# itself): every KEY=value as is, <UPPER>_* keys renamed to MENARA_*, values
# unchanged, except a database or role named like the legacy name, renamed
# to menara (POSTGRES_USER, POSTGRES_DB and DATABASE_URL); both written out
# when the old install relied on its compose defaults. Not copied: the keys
# install.sh writes, and the old volume overrides (the copies get this
# instance's names).
migrated_env() { # <old .env> <legacy name> <old project> <old POSTGRES_USER> <old POSTGRES_DB>
  prefix=$(printf '%s' "$2" | tr 'a-z-' 'A-Z_')_
  own='COMPOSE_PROJECT_NAME|MENARA_DIR|MENARA_VERSION|MENARA_HTTP_PORT|MENARA_VOLUME_[A-Z0-9_]+|MENARA_LEGACY_[A-Z_]+'
  for pair in $IMAGE_KEYS; do own="$own|${pair%%:*}"; done
  user=$4
  db=$5
  renames=
  if [ "$user" = "$2" ]; then
    user=menara
    renames="s|^POSTGRES_USER=.*|POSTGRES_USER=menara|; s|^\(DATABASE_URL=[\"']\{0,1\}[a-z][a-z0-9+.-]*://\)$2\([:@]\)|\1menara\2|;"
  fi
  if [ "$db" = "$2" ]; then
    db=menara
    renames="$renames s|^POSTGRES_DB=.*|POSTGRES_DB=menara|; s|^\(DATABASE_URL=.*@[^/@]*/\)$2\([\"'?]\)|\1menara\2|; s|^\(DATABASE_URL=.*@[^/@]*/\)$2\$|\1menara|;"
  fi
  sed -n "s/^$prefix\([A-Za-z0-9_]*=\)/MENARA_\1/; /^[A-Za-z_][A-Za-z0-9_]*=/p" "$1" |
    { grep -Ev "^($own)=" || :; } | sed "$renames"
  grep -q '^POSTGRES_USER=' "$1" || printf 'POSTGRES_USER=%s\n' "$user"
  grep -q '^POSTGRES_DB=' "$1" || printf 'POSTGRES_DB=%s\n' "$db"
  printf 'MENARA_LEGACY_NAME=%s\nMENARA_LEGACY_INSTANCE=%s\n' "$2" "$3"
}

# The old instance is idle: no deploy queued or running, no job waiting or
# running in its queues (asked of its own postgres and valkey).
old_idle() {
  # shellcheck disable=SC2016 # expands in the container
  n=$(docker compose -f "$old_dir/compose.yaml" exec -T postgres sh -c \
    'psql -X -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "SELECT count(*) FROM deployments WHERE status IN ('\''queued'\'', '\''running'\'')"' \
    2>>"$log_file" </dev/null) || n=
  matches "$n" '[0-9]+' || die "cannot count the old instance's deploys: its stack must be running (docker compose up -d in $old_dir)"
  [ "$n" = 0 ] || die "deploys queued or running in the old instance: $n. Wait until they finish, then run install.sh again"
  set --
  for q in $LEGACY_QUEUES; do set -- "$@" "$legacy-$q"; done
  n=$(docker compose -f "$old_dir/compose.yaml" exec -T valkey sh -c "$QUEUE_JOBS" sh "$@" 2>>"$log_file" </dev/null) || n=
  matches "$n" '[0-9]+' || die "cannot count the jobs in the old queues: its stack must be running (docker compose up -d in $old_dir)"
  [ "$n" = 0 ] || die "jobs waiting or running in the old queues ($*): $n. Wait until they finish, then run install.sh again"
}

# The old updater is idle: no update requested, none running (its status
# file, and its service when systemd can be asked). The service is oneshot:
# while update.sh runs it is "activating", so only inactive or failed count
# as idle.
old_updater_idle() {
  service=$legacy-updater@$old_instance.service
  if [ -e "$old_dir/updates/request.json" ]; then
    # Its .path unit may be off already (PathChanged never fires for a file
    # that is there): the service applies it when started by hand.
    die "--migrate-from: the old install has an update requested ($old_dir/updates/request.json): apply it first (systemctl start $service), wait for it to finish, then run install.sh again"
  fi
  if grep -qs '"state":"running"' "$old_dir/updates/status.json"; then
    die "--migrate-from: the old install has an update running ($old_dir/updates/status.json): let it finish first"
  fi
  if command -v systemctl >/dev/null 2>&1; then
    state=$(systemctl is-active "$service" </dev/null 2>/dev/null) || :
    case $state in
      inactive | failed) ;;
      *) die "--migrate-from: the old updater $service is ${state:-in an unknown state}: let it finish first" ;;
    esac
  fi
}

# Auto-update is off in the old instance (instance_settings, asked of its
# own postgres); anything but a clear "off" refuses.
old_auto_update_off() {
  # shellcheck disable=SC2016 # expands in the container
  v=$(docker compose -f "$old_dir/compose.yaml" exec -T postgres sh -c \
    'psql -X -U "$POSTGRES_USER" -d "$POSTGRES_DB" -tAc "SELECT auto_update FROM instance_settings WHERE id = 1"' \
    2>>"$log_file" </dev/null) || v=
  case $v in
    f) ;;
    t) die "--migrate-from: auto-update is on in the old instance: turn it off there (Admin, Updates), then run install.sh again" ;;
    *) die "--migrate-from: cannot read the old instance's auto-update setting: its stack must be running (docker compose up -d in $old_dir)" ;;
  esac
}

# cmp=-1, 0 or 1 for two tag versions (tag_cmp); anything else stops.
compare_versions() { # <a> <b>
  cmp=$(tag_cmp "$1" "$2") || cmp=
  case $cmp in
    -1 | 0 | 1) ;;
    *) die "cannot compare the versions $1 and $2" ;;
  esac
}

# Refuses a Postgres volume the release's Postgres must not start on: one
# holding a newer major, or other majors only (postgres:<major> would start
# an empty cluster next to them). An empty volume, or one holding the
# release's major, passes. Read-only, with the release's postgres image; a
# failed probe refuses too.
check_pg_volume() { # <option> <volume>
  pg_image=$(env_value POSTGRES_IMAGE "$pins")
  target=$(pg_major "$pg_image") || die "release v$version: the postgres image has no version tag"
  found=$(docker run --rm --network none --user 0 -v "$2:/v:ro" --entrypoint sh "$pg_image" \
    -c "$PG_DIRS" 2>>"$log_file" </dev/null) ||
    die "$1: cannot read the Postgres data directories in volume $2 (docker run of the release's postgres image)"
  high=
  majors=
  has_target=0
  for major in $(printf '%s\n' "$found" | sed -n -e 's/^\(data \)\{0,1\}\([0-9][0-9]*\)$/\2/p' -e 's/^root \([0-9][0-9]*\)$/\1/p'); do
    majors="${majors:+$majors, }$major"
    compare_versions "$major" "$target"
    if [ "$cmp" = 0 ]; then has_target=1; fi
    if [ -n "$high" ]; then compare_versions "$major" "$high"; else cmp=1; fi
    if [ "$cmp" = 1 ]; then high=$major; fi
  done
  [ -n "$high" ] || return 0
  compare_versions "$high" "$target"
  if [ "$cmp" = 1 ]; then
    die "$1: volume $2 holds Postgres $high data, newer than this release's Postgres $target: install a release whose Postgres is $high or later"
  fi
  if [ "$has_target" = 0 ]; then
    die "$1: volume $2 holds Postgres $majors data, not Postgres $target (this release's): upgrade the old stack's Postgres to $target first, or install a release whose Postgres is $high"
  fi
}

# The old install's Valkey and Garage are not newer than the release's:
# their data cannot go back to an older version.
check_old_stateful_pins() {
  for key in VALKEY_IMAGE GARAGE_IMAGE; do
    old_pin=$(env_value "$key" "$old_env")
    [ -n "$old_pin" ] || continue
    service=$(printf '%s' "${key%_IMAGE}" | tr '[:upper:]' '[:lower:]')
    matches "$old_pin" "$IMAGE_RE" || die "--migrate-from: $key in $old_env is not pinned by digest"
    old_v=$(tag_version "$old_pin") || die "--migrate-from: $key in $old_env has no version tag"
    new_pin=$(env_value "$key" "$pins")
    new_v=$(tag_version "$new_pin") || die "release v$version: the $service image has no version tag"
    compare_versions "$old_v" "$new_v"
    if [ "$cmp" = 1 ]; then
      die "--migrate-from: the old $key ($(pin_tag "$old_pin")) is newer than this release's ($(pin_tag "$new_pin")): its data cannot go back; install a release with $service $(pin_tag "$old_pin") or later"
    fi
  done
}

# Every check before --migrate-from changes anything.
migrate_preflight() {
  read_old
  for key in $ADOPT_REQUIRED; do
    [ -n "$(env_value "$key" "$old_env")" ] || die "--migrate-from: $key is missing in $old_env"
  done
  old_image=$(env_value "${old_upper}_IMAGE" "$old_env")
  matches "$old_image" "$IMAGE_RE" ||
    die "--migrate-from: no ${old_upper}_IMAGE pinned by digest in $old_env (is --legacy-name right?)"
  old_user=$(old_setting POSTGRES_USER)
  old_db=$(old_setting POSTGRES_DB)
  if [ -z "$old_user" ] || [ -z "$old_db" ]; then
    die "--migrate-from: cannot tell the old POSTGRES_USER and POSTGRES_DB; set both in $old_env"
  fi
  old_port=$(env_value "${old_upper}_HTTP_PORT" "$old_env")
  old_port=${old_port:-8080}
  matches "$old_port" '[0-9]{1,5}' || die "--migrate-from: ${old_upper}_HTTP_PORT in $old_env is not a port"
  if [ -n "$http_port" ] && [ "$http_port" != "$old_port" ]; then
    say "warning: the old stack served on 127.0.0.1:$old_port; with --http-port $http_port the tunnel or proxy must be repointed"
  fi
  http_port=${http_port:-$old_port}
  [ "$have_docker" = 1 ] || die "--migrate-from: Docker is not installed, so there is no stack to migrate"
  old_updater_idle
  for suffix in $INSTANCE_VOLUMES; do
    if volume_exists "${name}_$suffix"; then
      die "volume ${name}_$suffix already exists: --migrate-from copies into new volumes only"
    fi
  done
  copies=
  set --
  for pair in $old_volumes; do
    if volume_exists "${pair#*:}"; then
      copies="$copies $pair"
      if [ "${pair%%:*}" = postgres ]; then old_pg_volume=${pair#*:}; fi
      set -- "$@" -v "${pair#*:}:/from/${pair%%:*}:ro"
    elif [ "${pair%%:*}" = postgres ]; then
      die "--migrate-from: volume ${pair#*:} (the old database) not found"
    else
      say "no old volume ${pair#*:}: ${name}_${pair%%:*} starts empty"
    fi
  done
  check_pg_volume --migrate-from "$old_pg_volume"
  check_old_stateful_pins
  old_auto_update_off
  old_idle
  # Read-only, with the old app image already on this host.
  space=$(docker run --rm --pull never --network none --user 0 --entrypoint sh "$@" "$old_image" \
    -c "$VOLUME_SPACE" 2>>"$log_file" </dev/null) || space=
  matches "$space" '[0-9]+ [0-9]+' || die "--migrate-from: cannot measure the old volumes (docker run of ${old_upper}_IMAGE)"
  used=${space%% *}
  free=${space#* }
  # backups/ is copied into the new dir, on its filesystem, which may or may
  # not be the volumes' one: counted on both.
  backups=0
  if [ -d "$old_dir/backups" ]; then
    backups=$(du -sk "$old_dir/backups" | cut -f1)
    matches "$backups" '[0-9]+' || die "--migrate-from: cannot measure $old_dir/backups"
  fi
  need=$(((used + backups) + (used + backups) / 10))
  if [ "$free" -lt "$need" ]; then
    die "not enough free disk for the copies: they need $need KiB (the old volumes, $backups KiB of backups and 10%), $free KiB are free"
  fi
  # The new dir does not exist yet: its nearest existing parent.
  parent=$dir
  while [ ! -d "$parent" ]; do parent=$(dirname "$parent"); done
  dir_free=$(df -Pk "$parent" | awk 'NR == 2 { print $4 }')
  matches "$dir_free" '[0-9]+' || die "--migrate-from: cannot measure the free disk under $parent"
  dir_need=$((backups + backups / 10))
  if [ "$dir_free" -lt "$dir_need" ]; then
    die "not enough free disk under $parent for the backups/ copy: it needs $dir_need KiB (and 10%), $dir_free KiB are free"
  fi
}

# psql as <role> on the new postgres (see PSQL_AS).
pg_as() { compose exec -T postgres sh -c "$PSQL_AS" sh "$1" "$2"; }

# --cleanup-legacy: removes what is named after the legacy name, once.
cleanup_legacy() {
  read_old
  command -v docker >/dev/null 2>&1 || die "--cleanup-legacy: Docker is not installed"
  if [ -n "$(docker ps -q --filter "label=com.docker.compose.project=$old_project" </dev/null)" ]; then
    die "--cleanup-legacy: the old stack $old_project is running; it is removed only once stopped (docker compose down in $old_dir) and the migrated install works"
  fi
  step "Legacy objects of $old_project"
  volumes=
  for pair in $old_volumes; do
    v=${pair#*:}
    volume_exists "$v" || continue
    if legacy_named "$v"; then
      volumes="$volumes $v"
      say "volume $v"
    else
      say "keeps volume $v: not named after $legacy"
    fi
  done
  images=$(docker image ls --format '{{.Repository}} {{.Tag}} {{.ID}}' </dev/null |
    while read -r repo tag id; do
      legacy_named "$repo" || continue
      if [ "$tag" = "<none>" ]; then printf '%s\n' "$id"; else printf '%s\n' "$repo:$tag"; fi
    done | awk '!seen[$0]++')
  for ref in $images; do say "image $ref"; done
  units=
  templates=
  if [ -e "$sysroot$UNIT_DIR/$legacy-updater@.path" ] || [ -e "$sysroot$UNIT_DIR/$legacy-updater@.service" ]; then
    units="$legacy-updater@$old_instance.path $legacy-updater@$old_instance.service"
    say "units $units"
    if [ -n "$(find "$sysroot$UNIT_DIR" -path "*.wants/$legacy-updater@*" ! -name "$legacy-updater@$old_instance.*" 2>/dev/null)" ]; then
      say "keeps the unit templates $legacy-updater@.*: another old instance uses them"
    else
      templates="$UNIT_DIR/$legacy-updater@.path $UNIT_DIR/$legacy-updater@.service"
      say "unit templates $templates"
    fi
  fi
  remove_dir=0
  if legacy_named "$old_instance"; then
    remove_dir=1
    say "dir $old_dir"
  else
    say "keeps $old_dir: not named after $legacy (remove it by hand)"
  fi
  if [ "$dry_run" = 1 ]; then
    [ "$yes" = 1 ] || say "dry run: a real run asks you to type yes (or pass --yes) before removing these."
  elif [ "$yes" = 0 ]; then
    printf 'Remove these? The migrated install is not touched. Type yes: '
    answer=
    { read -r answer </dev/tty; } 2>/dev/null || die "no terminal to ask on: pass --yes"
    [ "$answer" = yes ] || die "nothing removed (the answer was not yes)"
  fi
  # The stopped containers and the network; the volumes go one by one.
  run docker compose -f "$old_dir/compose.yaml" down
  for v in $volumes; do
    if [ "$dry_run" = 0 ] && [ -n "$(docker ps -aq --filter "volume=$v" </dev/null)" ]; then
      die "volume $v is still used by a container outside the old stack: not removed"
    fi
    run docker volume rm "$v"
  done
  for ref in $images; do run docker image rm "$ref"; done
  # shellcheck disable=SC2086 # unit names, no spaces
  if [ -n "$units" ]; then run systemctl disable --now $units; fi
  if [ -n "$templates" ]; then
    # shellcheck disable=SC2086
    run rm -f $templates
    run systemctl daemon-reload
  fi
  if [ "$remove_dir" = 1 ]; then run rm -rf "$old_dir"; fi
  say ""
  if [ "$dry_run" = 1 ]; then say "dry run: nothing was changed."; else say "The legacy objects of $old_project are removed."; fi
}

# Reads the MENARA_RESTORE_S3_* lines of --s3-env-file into the environment
# (exported for `docker compose run -e NAME`, which passes values without
# putting them in an argument).
load_s3_env() { # <file>
  if [ ! -f "$1" ] || [ -L "$1" ] || [ ! -r "$1" ]; then die "--s3-env-file: cannot read $1"; fi
  case $(stat -c '%a' "$1") in
    600 | 400) ;;
    *) die "--s3-env-file: $1 must be mode 0600" ;;
  esac
  if [ "$dry_run" = 0 ] && [ "$(stat -c '%u' "$1")" != 0 ]; then
    die "--s3-env-file: $1 must be owned by root"
  fi
  for key in $RESTORE_S3_KEYS; do
    eval "$key=\$(env_value $key \"\$1\")"
    export "${key?}"
  done
  matches "$MENARA_RESTORE_S3_ENDPOINT" 'https?://[A-Za-z0-9.-]+(:[0-9]{1,5})?/?' ||
    die "--s3-env-file: MENARA_RESTORE_S3_ENDPOINT must be http(s)://host[:port]"
  MENARA_RESTORE_S3_REGION=${MENARA_RESTORE_S3_REGION:-auto}
  MENARA_RESTORE_S3_FORCE_PATH_STYLE=${MENARA_RESTORE_S3_FORCE_PATH_STYLE:-true}
  matches "$MENARA_RESTORE_S3_REGION" '[a-z0-9-]{1,32}' || die "--s3-env-file: bad MENARA_RESTORE_S3_REGION"
  matches "$MENARA_RESTORE_S3_BUCKET" '[a-z0-9][a-z0-9.-]{1,62}' || die "--s3-env-file: bad MENARA_RESTORE_S3_BUCKET"
  matches "$MENARA_RESTORE_S3_ACCESS_KEY_ID" '[A-Za-z0-9+/=._-]{1,256}' || die "--s3-env-file: bad MENARA_RESTORE_S3_ACCESS_KEY_ID"
  matches "$MENARA_RESTORE_S3_SECRET_ACCESS_KEY" '[A-Za-z0-9+/=._~-]{1,256}' || die "--s3-env-file: bad MENARA_RESTORE_S3_SECRET_ACCESS_KEY"
  case $MENARA_RESTORE_S3_FORCE_PATH_STYLE in
    true | false) ;;
    *) die "--s3-env-file: MENARA_RESTORE_S3_FORCE_PATH_STYLE must be true or false" ;;
  esac
}

# Downloads <key><file> from the --s3-env-file bucket with a SigV4-signed GET;
# the keys go to curl in a 0600 config file, not in its arguments.
s3_get() { # <object key> <file>
  endpoint=${MENARA_RESTORE_S3_ENDPOINT%/}
  if [ "$MENARA_RESTORE_S3_FORCE_PATH_STYLE" = true ]; then
    url=$endpoint/$MENARA_RESTORE_S3_BUCKET/$1
  else
    url=${endpoint%%://*}://$MENARA_RESTORE_S3_BUCKET.${endpoint#*://}/$1
  fi
  (umask 077 && printf 'user = "%s:%s"\n' "$MENARA_RESTORE_S3_ACCESS_KEY_ID" \
    "$MENARA_RESTORE_S3_SECRET_ACCESS_KEY" >"$work/s3.curl")
  curl -fsS --max-time 120 -K "$work/s3.curl" --aws-sigv4 "aws:amz:$MENARA_RESTORE_S3_REGION:s3" \
    -H "x-amz-content-sha256: $EMPTY_SHA256" -o "$2" "$url" </dev/null
}

main() {
  version=
  channel=
  dir=/opt/menara
  hostname=
  http_port=
  adopt=
  restore=
  key_file=
  s3_env_file=
  migrate_from=
  cleanup=
  legacy=
  yes=0
  old_dir=
  old_units=
  old_units_off=0
  old_stopped=0
  dry_run=0
  changed=0
  work=
  while [ $# -gt 0 ]; do
    case $1 in
      --version | --channel | --dir | --hostname | --http-port | --adopt | --restore | --secrets-key-file | --s3-env-file | --migrate-from | --cleanup-legacy | --legacy-name)
        [ $# -ge 2 ] || die "$1 needs a value"
        case $1 in
          --version) version=$2 ;;
          --channel) channel=$2 ;;
          --dir) dir=$2 ;;
          --hostname) hostname=$2 ;;
          --http-port) http_port=$2 ;;
          --adopt) adopt=$2 ;;
          --restore) restore=$2 ;;
          --secrets-key-file) key_file=$2 ;;
          --s3-env-file) s3_env_file=$2 ;;
          --migrate-from) migrate_from=$2 ;;
          --cleanup-legacy) cleanup=$2 ;;
          --legacy-name) legacy=$2 ;;
        esac
        shift 2
        ;;
      --dry-run) dry_run=1; shift ;;
      --yes) yes=1; shift ;;
      -h | --help) usage 0 ;;
      *) die "unknown argument: $1 (see --help)" ;;
    esac
  done

  if [ -n "$version" ]; then
    matches "$version" "v$VERSION_RE" || die "--version must be vX.Y.Z or vX.Y.Z-beta.N"
    version=${version#v}
  fi
  case $channel in
    "" | stable | beta) ;;
    *) die "--channel must be stable or beta" ;;
  esac
  case $version in
    *-beta.*)
      [ "$channel" != stable ] || die "v$version is a beta release; use --channel beta"
      channel=beta
      ;;
  esac
  channel=${channel:-stable}
  if [ -n "$hostname" ]; then
    matches "$hostname" "$HOST_RE" || die "--hostname must be a bare host name, e.g. app.example.com"
  fi
  if [ -n "$http_port" ]; then
    if ! matches "$http_port" '[0-9]{1,5}' || [ "$http_port" -lt 1 ] || [ "$http_port" -gt 65535 ]; then
      die "--http-port must be a port number"
    fi
  fi
  [ -z "$adopt" ] || [ -z "$restore" ] || die "--adopt and --restore cannot be combined"
  [ -z "$key_file" ] || [ -n "$restore" ] || die "--secrets-key-file is only for --restore"
  case $restore in
    s3://*) [ -n "$s3_env_file" ] || die "--restore s3://... needs --s3-env-file <file> with the bucket and its keys" ;;
    *) [ -z "$s3_env_file" ] || die "--s3-env-file is only for --restore s3://..." ;;
  esac
  if [ -n "$restore" ] && [ -z "$hostname" ]; then
    die "--restore needs --hostname: the restored passkeys and sessions are bound to it"
  fi
  if [ -n "$migrate_from" ] || [ -n "$cleanup" ]; then
    [ -z "$migrate_from" ] || [ -z "$cleanup" ] || die "--migrate-from and --cleanup-legacy cannot be combined"
    [ -z "$adopt$restore" ] || die "--migrate-from and --cleanup-legacy cannot be combined with --adopt or --restore"
    [ -n "$legacy" ] || die "--migrate-from and --cleanup-legacy need --legacy-name <the product's previous name>"
    if ! matches "$legacy" "$LEGACY_NAME_RE" || [ "$legacy" = menara ]; then
      die "--legacy-name must be the product's previous name in lower case ([a-z][a-z0-9-]*), and not menara"
    fi
    old_dir=${migrate_from:-$cleanup}
    old_dir=${old_dir%/}
    case $old_dir in
      *..*) die "the old dir must be an absolute path without .." ;;
      /?*) ;;
      *) die "the old dir must be an absolute path" ;;
    esac
    matches "${old_dir##*/}" "$NAME_RE" || die "the old dir's name is not usable: $old_dir"
    [ -z "$hostname" ] || [ -z "$migrate_from" ] ||
      die "--migrate-from keeps the old BETTER_AUTH_URL (passkeys are bound to it): drop --hostname"
  else
    [ -z "$legacy" ] || die "--legacy-name is only for --migrate-from and --cleanup-legacy"
  fi
  [ "$yes" = 0 ] || [ -n "$cleanup" ] || die "--yes is only for --cleanup-legacy"

  # The updater units watch /opt/%i, so an instance lives in /opt/<name>. The
  # tests point the root elsewhere, and read the host checks' files below
  # (os-release, systemd) from a fake host, for a dry run only.
  root=/opt
  sysroot=
  if [ "$dry_run" = 1 ] && [ -n "${MENARA_INSTALL_ROOT:-}" ]; then root=$MENARA_INSTALL_ROOT; fi
  if [ "$dry_run" = 1 ] && [ -n "${MENARA_INSTALL_SYSROOT:-}" ]; then sysroot=${MENARA_INSTALL_SYSROOT%/}; fi
  dir=${dir%/}
  name=${dir#"$root"/}
  # --cleanup-legacy works on the old dir only.
  if [ -z "$cleanup" ] && { [ "$dir" != "$root/$name" ] || ! matches "$name" "$NAME_RE"; }; then
    die "--dir must be $root/<name>, <name> in lower case letters, digits, - and _ (the updater units watch /opt/<name>)"
  fi
  env_file=$dir/.env

  if [ -n "$migrate_from" ]; then
    [ ! -e "$dir" ] || die "$dir already exists: --migrate-from installs into a new dir"
    [ "$dir" != "$old_dir" ] || die "--migrate-from: the old dir cannot be --dir"
    if legacy_named "$name"; then die "--dir: $name is named after the legacy name; pick a new name"; fi
  fi
  if [ -e "$env_file" ] && [ -z "$adopt" ] && [ -z "$cleanup" ]; then
    die "$env_file already exists: this dir is installed (updates come from Menara; --adopt takes over a stack)"
  fi

  # --- host ------------------------------------------------------------------

  [ "$(id -u)" -eq 0 ] || host_problem "run as root (sudo sh install.sh ...)"
  os_id=
  os_codename=
  os_release=$sysroot/etc/os-release
  if [ -r "$os_release" ]; then
    # shellcheck source=/dev/null
    os_id=$(. "$os_release" && printf '%s' "${ID:-}")
    # shellcheck source=/dev/null
    os_codename=$(. "$os_release" && printf '%s' "${UBUNTU_CODENAME:-${VERSION_CODENAME:-}}")
  fi
  # Any systemd distribution runs menara on Docker Engine; only Debian and
  # Ubuntu get Docker installed from Docker's apt repository (step 1).
  apt_host=0
  case $os_id in debian | ubuntu) apt_host=1 ;; esac
  case $(uname -m) in
    x86_64 | amd64 | aarch64 | arm64) ;;
    *) host_problem "only amd64 and arm64 are supported (this host: $(uname -m))" ;;
  esac
  [ -d "$sysroot/run/systemd/system" ] || host_problem "systemd is not running on this host"
  for tool in curl openssl sha256sum stat; do
    command -v "$tool" >/dev/null 2>&1 || die "$tool is required"
  done
  # compose.yaml bind-mounts <dir>/updates and <dir>/backups without SELinux
  # relabeling (:z), so an enforcing host would deny the app those dirs.
  if selinux_enforcing; then
    host_problem "SELinux is enforcing on this host: menara's bind mounts are not relabeled for it, so this host is not supported yet (permissive or disabled SELinux is)"
  fi

  work=$(mktemp -d)
  log_file=$work/install.log
  : >"$log_file"
  trap on_exit EXIT
  trap 'exit 1' INT TERM HUP

  if [ -n "$cleanup" ]; then
    cleanup_legacy
    return 0
  fi

  # --- restore source --------------------------------------------------------

  restore_src=
  restore_name=
  restore_key=
  if [ -n "$restore" ]; then
    [ -n "$key_file" ] || die "--restore needs --secrets-key-file <file> with the SECRETS_KEY the backup was taken with"
    case $restore in
      s3://*)
        restore_key=${restore#s3://}
        case $restore_key in */) ;; *) restore_key=$restore_key/ ;; esac
        case $restore_key in *..*) die "--restore: no .. in an object key" ;; esac
        if [ "${#restore_key}" -gt 511 ] || ! matches "$restore_key" "$OBJECT_KEY_RE"; then
          die "--restore: s3://<key>/ is the backup's full folder key in the bucket, including the destination's key prefix, e.g. s3://<prefix>menara-backups/<instance>/<name>/ (restoreArg in get_instance_backups)"
        fi
        load_s3_env "$s3_env_file"
        mkdir "$work/s3-backup"
        restore_src=$work/s3-backup
        s3_get "${restore_key}manifest.json" "$restore_src/manifest.json" ||
          die "--restore: cannot download ${restore_key}manifest.json from the --s3-env-file bucket; the key must include the destination's key prefix (restoreArg in get_instance_backups)"
        ;;
      local:*)
        path=${restore#local:}
        path=${path%/}
        case $path in *..* | /*) die "--restore local:<instance>/<name>/ is a path inside $dir/backups" ;; esac
        restore_src=$dir/backups/$path
        restore_key=local:$path/
        ;;
      *)
        # A folder on this host (absolute or relative).
        restore_src=${restore%/}
        restore_name=${restore_src##*/}
        matches "$restore_name" '[A-Za-z0-9_][A-Za-z0-9._-]{0,200}' || die "--restore: unusable backup folder name"
        restore_key=local:$name/$restore_name/
        ;;
    esac
    [ -f "$restore_src/manifest.json" ] || die "--restore: $restore_src/manifest.json not found"
    backup_version=$(sed -n 's/^  "version": "\([^"]*\)",\{0,1\}$/\1/p' "$restore_src/manifest.json" | head -n 1)
    matches "$backup_version" "$VERSION_RE" || die "--restore: the manifest has no release version"
    backup_fp=$(sed -n 's/^  "secretsKeyFingerprint": "\([0-9a-f]\{16\}\)",\{0,1\}$/\1/p' "$restore_src/manifest.json" | head -n 1)
    [ -r "$key_file" ] || die "--secrets-key-file: cannot read $key_file"
    restore_secrets_key=$(tr -d ' \t\r\n' <"$key_file")
    [ "$(printf '%s' "$restore_secrets_key" | openssl base64 -d -A 2>/dev/null | wc -c | tr -d ' ')" = 32 ] ||
      die "--secrets-key-file: not a base64 key of 32 bytes"
    [ "$(printf '%s' "$restore_secrets_key" | sha256sum | cut -c1-16)" = "$backup_fp" ] ||
      die "--secrets-key-file: the key does not match the backup's SECRETS_KEY fingerprint"
    if [ -n "$version" ] && [ "$version" != "$backup_version" ]; then
      die "--restore: the backup is from $backup_version; a restore installs that version (drop --version)"
    fi
    version=$backup_version
    case $version in *-beta.*) channel=beta ;; esac
  fi

  # --- release ---------------------------------------------------------------

  if [ -z "$version" ]; then
    if [ "$channel" = beta ]; then
      fetch "$API/releases?per_page=1" "$work/latest.json" || die "cannot read the latest release from GitHub"
    else
      fetch "$API/releases/latest" "$work/latest.json" || die "cannot read the latest stable release from GitHub"
    fi
    version=$(grep -o '"tag_name": *"v[^"]*"' "$work/latest.json" | head -n 1 | sed 's/.*"v\([^"]*\)"/\1/')
    matches "$version" "$VERSION_RE" || die "the latest release has no usable version tag"
  fi

  for asset in release.json $ASSETS; do
    fetch "$RELEASE_BASE/v$version/$asset" "$work/$asset" || die "release v$version: cannot download $asset"
  done
  rel=$work/release.json
  if ! one_line_json "$rel" 16384 || [ "$(json_str version "$rel")" != "$version" ]; then
    die "release v$version: release.json is invalid"
  fi
  for asset in $RELEASE_ASSETS; do
    sum=$(sha256sum <"$work/$asset")
    [ "${sum%% *}" = "$(json_str "$asset" "$rel")" ] ||
      die "release v$version: $asset does not match its sha256 in release.json"
  done
  pins=$work/pins.env
  printf 'MENARA_VERSION=%s\n' "$version" >"$pins"
  for pair in $IMAGE_KEYS; do
    img=$(json_str "${pair#*:}" "$rel") || die "release v$version: release.json has no ${pair#*:} image"
    matches "$img" "$IMAGE_RE" || die "release v$version: the ${pair#*:} image is not pinned by digest"
    printf '%s=%s\n' "${pair%%:*}" "$img" >>"$pins"
  done
  say "menara $version ($channel) into $dir"

  # --- the volumes: adopt's old stack, or none for a fresh install -----------

  copied=
  preexisting=
  have_docker=0
  if command -v docker >/dev/null 2>&1; then have_docker=1; fi
  if [ -n "$adopt" ]; then
    if [ ! -r "$adopt" ] || [ ! -f "$adopt" ]; then die "--adopt: cannot read $adopt"; fi
    for key in $ADOPT_REQUIRED; do
      [ -n "$(env_value "$key" "$adopt")" ] || die "--adopt: $key is missing in $adopt"
    done
    [ "$have_docker" = 1 ] || die "--adopt: Docker is not installed, so there is no stack to adopt"
    for pair in $ADOPT_VOLUMES; do
      volume=${pair#*:}
      if [ "${pair%%:*}" = POSTGRES ]; then adopt_pg_volume=$volume; fi
      if volume_exists "$volume"; then
        # Stopped containers count: `up` or a restart policy would bring them back.
        if [ -n "$(docker ps -aq --filter "volume=$volume" </dev/null)" ]; then
          die "--adopt: volume $volume is in use: remove the old stack's containers first (docker compose down, without -v)"
        fi
      elif [ "${pair%%:*}" = POSTGRES ]; then
        die "--adopt: volume $volume (the old database) not found"
      fi
    done
    # Postgres only: the old stack's other images are not pinned by version.
    check_pg_volume --adopt "$adopt_pg_volume"
    old_port=$(env_value MENARA_HTTP_PORT "$adopt")
    old_port=${old_port:-$ADOPT_DEFAULT_PORT}
    if [ -n "$http_port" ] && [ "$http_port" != "$old_port" ]; then
      say "warning: the old stack served on 127.0.0.1:$old_port; with --http-port $http_port the tunnel or proxy must be repointed"
    fi
    http_port=${http_port:-$old_port}
  elif [ -n "$migrate_from" ]; then
    migrate_preflight
  elif [ "$have_docker" = 1 ]; then
    # A restore too: it must never replace data it did not install.
    if volume_exists "${name}_postgres"; then
      die "volume ${name}_postgres already exists: an earlier install of $name left its data (use --adopt, or remove the volume)"
    fi
    for suffix in $INSTANCE_VOLUMES; do
      if volume_exists "${name}_$suffix"; then preexisting="$preexisting ${name}_$suffix"; fi
    done
  fi
  port=${http_port:-8080}

  # --- 1. Docker -------------------------------------------------------------

  step "Docker"
  if [ "$have_docker" = 1 ] && docker compose version >/dev/null 2>&1 </dev/null; then
    say "found: $(docker compose version 2>/dev/null </dev/null | head -n 1)"
    require_compose
  elif [ "$apt_host" = 0 ]; then
    die "Docker Engine with the Compose v2 plugin ($MIN_COMPOSE or later) is required: install both from Docker's instructions for ${os_id:-this distribution} ($DOCKER_DOCS), start docker.service, then run install.sh again"
  elif pkg=$(distro_docker); then
    die "the distribution's $pkg package is installed; Docker's docker-ce conflicts with it. Remove it (apt-get remove $pkg) or add its Compose v2 (docker-compose-v2), then run install.sh again"
  elif [ "$have_docker" = 1 ]; then
    die "docker is installed without Compose v2: install docker-compose-plugin (Docker's repository), then run install.sh again"
  else
    say "Docker Engine is missing: installing from Docker's apt repository"
    arch=$(dpkg --print-architecture 2>/dev/null || echo amd64)
    run apt-get update
    run apt-get install -y ca-certificates curl
    run install -m 0755 -d /etc/apt/keyrings
    run curl -fsSL "https://download.docker.com/linux/$os_id/gpg" -o /etc/apt/keyrings/docker.asc
    run chmod a+r /etc/apt/keyrings/docker.asc
    cat >"$work/docker.sources" <<EOF
Types: deb
URIs: https://download.docker.com/linux/$os_id
Suites: $os_codename
Components: stable
Architectures: $arch
Signed-By: /etc/apt/keyrings/docker.asc
EOF
    run install -m 0644 "$work/docker.sources" /etc/apt/sources.list.d/docker.sources
    run apt-get update
    run apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
    run systemctl enable --now docker.service
    if [ "$dry_run" = 0 ]; then require_compose; fi
  fi
  # A dry run that would install Docker has no engine to ask yet.
  if [ "$dry_run" = 0 ] || [ "$have_docker" = 1 ]; then require_engine; fi

  # --- 2. The install dir ----------------------------------------------------

  step "Install dir"
  run install -d -m 0755 "$dir"
  # The app (uid/gid 1001) writes request.json here; root writes the rest.
  run install -d -m 1770 -o 0 -g "$APP_GID" "$dir/updates"
  run install -d -m 0750 -o "$APP_UID" -g "$APP_GID" "$dir/backups"
  run install -m 0644 "$work/compose.yaml" "$dir/compose.yaml"
  run install -m 0644 "$work/env.example" "$dir/env.example"

  # --- 3. .env ---------------------------------------------------------------

  step ".env"
  new_env=$work/new.env
  (umask 077 && : >"$new_env")
  {
    printf '# menara instance %s, written by install.sh. Keep it 0600: it holds the\n' "$name"
    printf '# secrets. env.example documents every key.\n'
    printf 'COMPOSE_PROJECT_NAME=%s\n' "$name"
    printf 'MENARA_DIR=%s\n' "$dir"
    cat "$pins"
    printf 'MENARA_HTTP_PORT=%s\n' "$port"
  } >>"$new_env"

  if [ -n "$adopt" ]; then
    for key in $ADOPT_KEYS; do
      line=$(env_line "$key" "$adopt") || line=
      [ -n "$line" ] || continue
      if [ "$key" = BETTER_AUTH_URL ] && [ -n "$hostname" ]; then continue; fi
      if [ "$key" = DATABASE_URL ]; then
        # The old stack may have reached Postgres by its container_name.
        fixed=$(printf '%s\n' "$line" | sed 's|^\(DATABASE_URL=.*@\)[^@/:]*\(:[0-9]*\)\{0,1\}/|\1postgres:5432/|')
        if [ "$fixed" != "$line" ]; then say "DATABASE_URL: host set to postgres"; fi
        line=$fixed
      fi
      printf '%s\n' "$line" >>"$new_env"
      copied="$copied $key"
    done
    say "copied from $adopt:$copied"
  elif [ -n "$migrate_from" ]; then
    migrated_env "$old_env" "$legacy" "$old_project" "$old_user" "$old_db" >>"$new_env"
    say "copied from $old_env, ${old_upper}_* keys renamed to MENARA_*"
  fi

  # Generated when not copied. Hex where a value goes into a URL or must be
  # hex (Garage, imgproxy).
  if [ -n "$hostname" ]; then
    add BETTER_AUTH_URL "https://$hostname"
  elif ! have BETTER_AUTH_URL; then
    add BETTER_AUTH_URL "http://localhost:$port"
  fi
  if ! have POSTGRES_PASSWORD; then
    pg_password=$(hex 32)
    add POSTGRES_USER postgres
    add POSTGRES_DB menara
    add POSTGRES_PASSWORD "$pg_password"
    add DATABASE_URL "postgres://postgres:$pg_password@postgres:5432/menara"
  fi
  have BETTER_AUTH_SECRET || add BETTER_AUTH_SECRET "$(b64)"
  if [ -n "$restore" ]; then add SECRETS_KEY "$restore_secrets_key"; fi
  have SECRETS_KEY || add SECRETS_KEY "$(b64)"
  have GARAGE_RPC_SECRET || add GARAGE_RPC_SECRET "$(hex 32)"
  have GARAGE_ADMIN_TOKEN || add GARAGE_ADMIN_TOKEN "$(b64)"
  if ! have S3_ACCESS_KEY || [ -z "$(env_value S3_ACCESS_KEY "$new_env")" ]; then
    # An adopted stack whose Garage was never provisioned gets a key too.
    grep -vE '^S3_(ACCESS|SECRET)_KEY=' "$new_env" >"$new_env.tmp" || true
    mv -f "$new_env.tmp" "$new_env"
    add S3_ACCESS_KEY "GK$(hex 12)"
    add S3_SECRET_KEY "$(hex 32)"
  fi
  have IMGPROXY_KEY || add IMGPROXY_KEY "$(hex 32)"
  have IMGPROXY_SALT || add IMGPROXY_SALT "$(hex 32)"
  if [ -n "$adopt" ]; then
    for pair in $ADOPT_VOLUMES; do
      volume=${pair#*:}
      if volume_exists "$volume"; then
        add "MENARA_VOLUME_${pair%%:*}" "$volume"
        say "keeps volume: MENARA_VOLUME_${pair%%:*}=$volume"
      fi
    done
  fi
  chmod 0600 "$new_env"
  say "keys: $(cut -d= -f1 "$new_env" | grep -v '^#' | tr '\n' ' ')"
  if [ -e "$env_file" ]; then
    run cp -p "$env_file" "$env_file.pre-adopt-$(date -u +%Y%m%dT%H%M%SZ)"
  fi
  say "writing $env_file (0600)"
  run install -m 0600 -o 0 -g 0 "$new_env" "$env_file"

  # --- 4. The updater --------------------------------------------------------

  step "Updater"
  # This instance's own updater, out of the app's reach; each successful
  # update replaces it with the release's.
  run install -d -m 0700 -o 0 -g 0 "$dir/.updater"
  run install -m 0700 -o 0 -g 0 "$work/update.sh" "$dir/.updater/update.sh"
  run install -m 0644 "$work/menara-updater@.path" "$work/menara-updater@.service" "$UNIT_DIR/"
  run systemctl daemon-reload
  # The service also runs once at boot (a request written before a reboot).
  run systemctl enable "menara-updater@$name.service"
  run systemctl enable --now "menara-updater@$name.path"

  # --- 5. Adopt or restore before the first start ----------------------------

  if [ -n "$adopt" ]; then
    step "Adopt"
    compose pull
    compose up -d --wait --wait-timeout "$WAIT_TIMEOUT" postgres
    # Checks that the schema equals the baseline's, then records it as applied.
    compose run --rm migrate menara migrate --adopt
  elif [ -n "$migrate_from" ]; then
    step "Migrate"
    # The old updater off first, so no update starts in the old stack while
    # this run pulls and copies (the rollback enables it again). The service
    # is never stopped here: a running update makes this run refuse.
    old_units_off=1
    for unit in $old_units; do
      case $unit in
        *.path) run systemctl disable --now "$unit" ;;
        *) run systemctl disable "$unit" ;;
      esac
    done
    old_updater_idle
    # The new images first: the old stack is down for the copies only.
    compose pull
    old_stopped=1
    # The app (it runs the workers) first, then a last look: nothing may
    # have started since the preflight.
    run docker compose -f "$old_dir/compose.yaml" stop app
    old_updater_idle
    if [ "$dry_run" = 0 ]; then old_idle; fi
    # down, not stop: restart: always would bring stopped containers back at
    # the next boot. The volumes stay.
    run docker compose -f "$old_dir/compose.yaml" down
    app_image=$(env_value MENARA_IMAGE "$pins")
    for pair in $copies; do
      suffix=${pair%%:*}
      # Labeled as compose labels its own, so it adopts them silently.
      run docker volume create --label "com.docker.compose.project=$name" \
        --label "com.docker.compose.volume=$suffix" "${name}_$suffix"
      run docker run --rm --network none --user 0 --entrypoint sh \
        -v "${pair#*:}:/from:ro" -v "${name}_$suffix:/to" "$app_image" -c 'cp -a /from/. /to/'
    done
    if [ -d "$old_dir/backups" ]; then run cp -a "$old_dir/backups/." "$dir/backups/"; fi
    if [ "$old_db" = "$legacy" ] || [ "$old_user" = "$legacy" ]; then
      compose up -d --wait --wait-timeout "$WAIT_TIMEOUT" postgres
      sql=
      if [ "$old_db" = "$legacy" ]; then
        say "renames database $legacy to menara (POSTGRES_DB, DATABASE_URL)"
        sql="ALTER DATABASE \"$legacy\" RENAME TO \"menara\";"
      fi
      if [ "$old_user" = "$legacy" ]; then
        say "renames role $legacy to menara (POSTGRES_USER, DATABASE_URL)"
        # A session cannot rename its own role: a temporary superuser does.
        sql="${sql:+$sql$NL}CREATE ROLE \"menara_rename\" SUPERUSER LOGIN;"
      fi
      pg_as "$old_user" "$sql"
      if [ "$old_user" = "$legacy" ]; then
        # The rename clears an MD5 password: set it again from .env.
        pg_as menara_rename "ALTER ROLE \"$legacy\" RENAME TO \"menara\";$NL\\getenv pw POSTGRES_PASSWORD${NL}ALTER ROLE \"menara\" PASSWORD :'pw';"
        pg_as menara 'DROP ROLE "menara_rename";'
      fi
    fi
  elif [ -n "$restore" ]; then
    step "Restore"
    compose pull
    if [ -n "$restore_name" ]; then
      run install -d -m 0750 -o "$APP_UID" -g "$APP_GID" "$dir/backups/$name"
      run cp -R "$restore_src" "$dir/backups/$name/$restore_name"
      run chown -R "$APP_UID:$APP_GID" "$dir/backups/$name/$restore_name"
    fi
    compose up -d --wait --wait-timeout "$WAIT_TIMEOUT" postgres valkey garage
    compose run --rm migrate
    case $restore in
      s3://*)
        # -e NAME passes the exported value without it being an argument.
        compose run --rm --no-deps \
          -e MENARA_RESTORE_S3_ENDPOINT -e MENARA_RESTORE_S3_REGION \
          -e MENARA_RESTORE_S3_BUCKET -e MENARA_RESTORE_S3_ACCESS_KEY_ID \
          -e MENARA_RESTORE_S3_SECRET_ACCESS_KEY -e MENARA_RESTORE_S3_FORCE_PATH_STYLE \
          app menara restore "$restore_key"
        ;;
      *) compose run --rm --no-deps app menara restore "$restore_key" ;;
    esac
  fi

  # --- 6. Start --------------------------------------------------------------

  step "Start"
  if [ -z "$adopt" ] && [ -z "$restore" ] && [ -z "$migrate_from" ]; then compose pull; fi
  compose up -d --wait --wait-timeout "$WAIT_TIMEOUT"
  if [ "$channel" = beta ] && [ -z "$adopt" ] && [ -z "$restore" ] && [ -z "$migrate_from" ]; then
    # A beta instance follows the beta channel and updates itself. The
    # variables expand inside the postgres container.
    # shellcheck disable=SC2016
    compose exec -T postgres sh -c 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -c "UPDATE instance_settings SET update_channel = '\''beta'\'', auto_update = true WHERE id = 1"'
  fi

  url=$(env_value BETTER_AUTH_URL "$new_env")
  host=${url#*://}
  host=${host%%/*}
  host=${host%%:*}
  http_port=$port
  if [ "$dry_run" = 0 ]; then
    healthy "$version" || die "menara started but /api/health does not report $version; see docker compose logs in $dir"
  fi

  say ""
  if [ "$dry_run" = 1 ]; then say "dry run: nothing was changed. After a real run:"; fi
  say "menara $version is running at $url (Caddy on 127.0.0.1:$port; point the tunnel or proxy there)."
  say "Caddy serves plain HTTP: put a TLS tunnel or proxy in front, and never publish 127.0.0.1:$port directly, or passwords and session cookies travel in cleartext."
  if [ -n "$migrate_from" ]; then
    say "Migrated from $old_dir: that stack is down, its dir, .env, units and volumes are kept as they were."
    say "Next: docker compose -f $dir/compose.yaml exec app menara remark (a dry run; then --apply). Once all works: install.sh --cleanup-legacy $old_dir --legacy-name $legacy."
  elif [ -z "$adopt" ] && [ -z "$restore" ]; then
    say "Create the first admin at $url/setup."
  fi
  say "Save SECRETS_KEY from $env_file somewhere offline (a password manager): it is never in a backup, and a restore needs it."
}

# Fatal in a real run, a notice in a dry run.
host_problem() {
  if [ "$dry_run" = 1 ]; then say "dry run: a real run would stop here: $1"; else die "$1"; fi
}

have() { grep -qE "^$1=" "$new_env"; }
add() { printf '%s=%s\n' "$1" "$2" >>"$new_env"; }

# Last, so a partly downloaded script (curl | sh) runs nothing.
main "$@"
