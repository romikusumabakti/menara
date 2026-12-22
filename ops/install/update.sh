#!/bin/sh
# menara host updater. Runs as root from menara-updater@<instance>.service
# when the app writes <dir>/updates/request.json (and once at boot), and
# applies that update or restore with docker compose in <dir>.
#
#   usage: <dir>/.updater/update.sh <install dir>
#
# Each instance has its own copy in <dir>/.updater (0700 root), with the
# updater's private state: the lock, the previous pins (previous.env,
# compose.yaml.prev) and the last good .env (.env.prev). After a successful
# run it installs the update.sh of the release now running there, checked
# against release.json's sha256, for the next run.
#
# Postgres, Valkey and Garage keep their data on volumes that an older image
# may not read once a newer one wrote them, so .updater/stateful.env holds the
# newest pin of each that ever started here (the high-water). Every set of
# pins written to .env (update, rollback, restore) first keeps the high-water
# of any stateful image it would move backward.
#
# postgres:<major> keeps its cluster in /var/lib/postgresql/<major>/docker, so
# an update to a newer major makes an empty cluster beside the old one on the
# same volume (in a one-off container: the image's entrypoint refuses to while
# another major's cluster is there) and loads a dump into it; the old cluster
# stays as it was, which is what a rollback goes back to.
# .updater/postgres-upgrade.pending marks such an update (or a restore whose
# release moves to a newer major) from before the new Postgres first starts
# until its high-water is raised (or a rollback succeeded). A run killed in
# between (SIGKILL, power loss) has no EXIT trap, so the next run (the boot
# run at the latest) rolls back to the old major before anything else. Such
# a restore of an S3 backup first copies it to the local backups dir with the
# running images (`menara backup fetch`): the new major's empty cluster has no
# backup destination to read it from.
#
# Trust boundary: <dir>/updates is writable by the app (gid 1001), so the
# request is untrusted. It is read once, accepted only as the exact canonical
# single line lib/updates/request.ts writes (no JSON parser on the host), and
# only validated values are ever used or logged. Everything this script
# creates there is root-owned in a sticky dir, so the app cannot swap it.
# Nothing from .env except versions and image tags is logged, and there is no
# `set -x`.
#
# .env and compose.yaml are only ever replaced by a complete file (written
# next to them and renamed); a failed write leaves them as they were.
#
# Progress goes to <dir>/updates/status.json (written atomically, 0640
# root:1001, the app only reads it) and <dir>/updates/logs/<runId>.log.
# Exit status: 0 when nothing was requested, another run holds the lock, or
# the run succeeded; 143, 130 or 129 when TERM, INT or HUP ended the run; 1
# otherwise. The status file has the code either way.
set -eu

APP_GID=1001
RELEASE_BASE=https://github.com/romikusumabakti/menara/releases/download
WAIT_TIMEOUT=180
HEALTH_ATTEMPTS=20
HEALTH_INTERVAL=3
LOG_TAIL_LINES=20

VERSION_RE='[0-9]+\.[0-9]+\.[0-9]+(-beta\.[0-9]+)?'
IMAGE_RE='[a-z0-9./_-]+(:[A-Za-z0-9._-]+)?@sha256:[a-f0-9]{64}'
# No interval over 255 (RE_DUP_MAX on musl); the length is checked apart.
OBJECT_KEY_RE='(local:)?[A-Za-z0-9_][A-Za-z0-9._/-]*'
REQUESTED_RE='"requestedBy":"[A-Za-z0-9_-]{1,64}","requestedAt":"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{3})?Z"'
# .env key -> release.json images key. MENARA_VERSION is pinned with them.
IMAGE_KEYS='MENARA_IMAGE:app POSTGRES_IMAGE:postgres VALKEY_IMAGE:valkey GARAGE_IMAGE:garage IMGPROXY_IMAGE:imgproxy CADDY_IMAGE:caddy'
# The images whose data must never be opened by an older one.
STATEFUL_KEYS='POSTGRES_IMAGE VALKEY_IMAGE GARAGE_IMAGE'
# Run by `sh` in a one-off postgres container: "<used KiB> <free KiB>" of the
# Postgres volume. du exits 1 when a file of the running cluster vanishes
# mid-walk, so only its output counts (the sizes are checked here).
# shellcheck disable=SC2016 # expanded by the container's sh
PG_SPACE='u=$(du -sk /var/lib/postgresql 2>/dev/null; true); f=$(df -Pk /var/lib/postgresql | tail -n 1) && set -- $f && echo "${u%%[!0-9]*} $4"'
# Run by `bash` in a one-off container of the new Postgres major's image (its
# env from compose.yaml, so no secret is in the arguments): makes that major's
# cluster with the image's own init functions (its docker-entrypoint.sh is made
# to be sourced), minus its refusal to do so while another major's cluster is
# on the volume. Like the entrypoint, it prepares the directories as root and
# runs the init as postgres (gosu, the same snippet again); the image's failed
# start leaves <major>/ root-owned. The cluster is made in
# <major>/docker.menara-init and renamed to <major>/docker once complete: a run
# cut off in the middle leaves no half-made cluster that a later start would
# take as initialized. Nothing happens when the cluster exists; an empty
# <major>/docker (left by a failed start) is replaced; anything else in it
# fails the run. Only paths under the new major's directory are touched. As
# PID 1, bash ignores TERM without a trap; with it, bash exits once the current
# command (at most the init itself) returns, before the rename. The temp
# server starts without the service's args: mirror any future `command:` of
# the postgres service in compose.yaml here.
# shellcheck disable=SC2016 # expanded by the container's bash
PG_INIT='set -Eeo pipefail
trap "exit 143" TERM
trap "exit 130" INT
source /usr/local/bin/docker-entrypoint.sh
docker_setup_env
if [ "$(id -u)" != 0 ]; then
  case $PGDATA in *.menara-init) ;; *) echo "postgres: run the cluster init as root" >&2; exit 1 ;; esac
  docker_verify_minimum_env
  docker_init_database_dir
  pg_setup_hba_conf postgres
  export PGPASSWORD=$POSTGRES_PASSWORD
  docker_temp_server_start postgres
  docker_setup_db
  docker_temp_server_stop
  exit 0
fi
final=/var/lib/postgresql/$PG_MAJOR/docker
if [ "$PGDATA" != "$final" ]; then echo "postgres: unexpected PGDATA $PGDATA" >&2; exit 1; fi
if [ -n "$DATABASE_ALREADY_EXISTS" ]; then echo "postgres: $final is already initialized"; exit 0; fi
if [ -e "$final" ] && ! rmdir "$final"; then echo "postgres: $final holds files but no cluster; remove it by hand" >&2; exit 1; fi
export PGDATA=$final.menara-init
rm -rf "$PGDATA"
docker_create_db_directories
gosu postgres bash -c "$BASH_EXECUTION_STRING"
mv -T "$PGDATA" "$final"
echo "postgres: $final initialized"'
# A Postgres major upgrade needs free room for 1.5 times the volume plus 1 GiB.
PG_SPACE_MARGIN_KIB=1048576
# The release assets pinned with the images, by sha256 in release.json.
RELEASE_ASSETS='compose.yaml update.sh'
NL='
'
ESC=$(printf '\033')
BEL=$(printf '\007')

die() {
  printf 'update.sh: %s\n' "$1" >&2
  exit 1
}

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# The whole value is one line matching the ERE.
matches() {
  case $1 in *"$NL"*) return 1 ;; esac
  printf '%s\n' "$1" | grep -Eqx -- "$2"
}

# Group ownership for the app only applies when running as root (the tests
# run unprivileged).
own() {
  if [ "$euid" -eq 0 ]; then chown "0:$APP_GID" "$@"; fi
}

# A real (not symlinked) file or dir of the given type owned by us.
owned() { # <-type letter> <path>
  [ ! -L "$2" ] && [ -n "$(find "$2" -prune -type "$1" -user "$euid" 2>/dev/null)" ]
}

log() {
  printf '%s %s\n' "$(now)" "$1" >>"$log_file"
  printf '%s\n' "$1" >&2
}

# Runs a command with its output in the log (and in $work/out). The command
# is logged on one line.
run_logged() {
  log "+ $(printf '%s' "$*" | tr '\n' ' ')"
  rc=0
  "$@" >"$work/out" 2>&1 || rc=$?
  cat "$work/out" >>"$log_file"
  if [ "$rc" -ne 0 ]; then log "exit status $rc"; fi
  return "$rc"
}

json_or_null() {
  if [ -n "$1" ]; then printf '"%s"' "$1"; else printf 'null'; fi
}

# The last log lines as a JSON array: ANSI escape sequences (CSI, OSC, then
# any other ESC pair) and control characters dropped, each line cut to 300
# bytes without leaving a partial UTF-8 sequence, quotes and backslashes
# escaped.
log_tail_json() {
  tail -n "$LOG_TAIL_LINES" "$log_file" |
    LC_ALL=C sed -e "s|$ESC\\[[0-?]*[ -/]*[@-~]||g" \
      -e "s|$ESC][^$BEL]*$BEL||g" -e "s|$ESC][^$ESC]*$ESC\\\\||g" -e "s|$ESC.||g" |
    LC_ALL=C tr '\011' ' ' |
    LC_ALL=C tr -d '\000-\010\013-\037\177' |
    LC_ALL=C awk '{ if (length($0) > 300) { $0 = substr($0, 1, 300); sub(/[\300-\367][\200-\277]*$/, "") } print }' |
    LC_ALL=C sed -e 's/\\/\\\\/g' -e 's/"/\\"/g' |
    awk 'BEGIN { printf "[" } { printf "%s\"%s\"", (NR > 1 ? "," : ""), $0 } END { printf "]" }'
}

# Renames <tmp> to updates/status.json. The app can create entries in
# updates/, so a directory (or anything else) planted under that name is
# removed first, and GNU `mv -T` never moves the file into one planted since.
replace_status() { # <tmp>
  target=$updates/status.json
  if [ -L "$target" ] || { [ -e "$target" ] && [ ! -f "$target" ]; }; then
    rm -rf "$target"
  fi
  if mv -fT "$1" "$target" 2>/dev/null; then return 0; fi
  rm -rf "$target"
  mv -fT "$1" "$target" || { rm -f "$1"; return 1; }
}

# Every value here is either a constant or validated, so none needs escaping.
# A write that fails (a full disk) leaves the previous status in place.
write_status() { # <state> [code]
  tmp=$(mktemp "$updates/.status.XXXXXX") || return 1
  if ! {
    printf '{"runId":"%s","action":%s,"version":%s,"from":%s,' \
      "$run_id" "$(json_or_null "$action")" "$(json_or_null "$version")" "$(json_or_null "$from")" &&
      printf '"step":"%s","state":"%s","code":%s,"startedAt":"%s","finishedAt":%s,' \
        "$step" "$1" "$(json_or_null "${2:-}")" "$started_at" "$(json_or_null "$finished_at")" &&
      if [ -n "$safety_location" ]; then
        printf '"safetyBackup":{"id":%s,"location":"%s","objectKey":"%s"},' \
          "$(json_or_null "$safety_id")" "$safety_location" "$safety_key"
      fi &&
      if [ "$restored" = 1 ]; then printf '"restored":true,'; fi &&
      if [ "$pg_upgrade" = 1 ]; then printf '"postgresUpgrade":true,'; fi &&
      printf '"logTail":%s}\n' "$(log_tail_json)"
  } >"$tmp" || ! grep -q '"logTail":\[.*\]}$' "$tmp" ||
    ! chmod 0640 "$tmp"; then
    rm -f "$tmp"
    return 1
  fi
  own "$tmp" || { rm -f "$tmp"; return 1; }
  replace_status "$tmp"
}

set_step() {
  step=$1
  log "step: $1"
  write_status running
}

# The final status, without exiting (the EXIT trap uses it too).
record_final() { # <state> [code]
  final=1
  finished_at=$(now)
  log "result: $1${2:+ ($2)}"
  write_status "$1" "${2:-}"
}

finish() { # <state> [code]: the final status, then exit
  record_final "$@"
  if [ "$1" = succeeded ]; then exit 0; fi
  exit 1
}

refuse() { finish refused "$1"; }

# An unexpected exit or a signal (TERM from systemd's stop or timeout, INT,
# HUP) in the middle of a run still recovers, with signals ignored meanwhile:
# - after `menara restore` ran: start the restore version again, restoreFailed
#   (a restore that raises the Postgres major and is not committed yet goes
#   back to the old cluster first);
# - after the previous lines were recorded: put them back (rolled_back);
# - before: nothing changed, failed (app and terminal started again when a
#   Postgres upgrade had stopped them).
# Then a request written during the run is picked up by a fresh run (not
# after a failed recovery of an interrupted Postgres upgrade).
# shellcheck disable=SC2317,SC2329 # invoked by the EXIT trap (SC2317 before 0.11)
on_exit() {
  status=$?
  set +e
  if [ "$running" = 1 ] && [ "$final" = 0 ]; then
    trap '' TERM INT HUP
    code=updaterError
    if [ -n "$caught" ]; then code=interrupted; fi
    log "unexpected exit in step $step (status $status${caught:+, SIG$caught})"
    if [ "$restore_invoked" = 1 ] && pg_raise_uncommitted; then
      if restore_previous; then
        record_final failed restoreFailed
      else
        record_final failed rollbackFailed
      fi
    elif [ "$restore_invoked" = 1 ]; then
      compose_up
      record_final failed restoreFailed
    elif [ "$pinned" = 1 ] && [ "$step" != rollback ]; then
      if restore_previous; then
        record_final rolled_back "$code"
      else
        record_final failed rollbackFailed
      fi
    elif [ "$pinned" = 1 ]; then
      record_final failed rollbackFailed
    else
      start_stopped
      record_final failed "$code"
    fi
  fi
  if [ -n "$work" ]; then rm -rf "$work"; fi
  # A recovery that failed would only fail again (the marker stays), so the
  # request waits for an operator.
  if [ "$running" = 1 ] && [ -z "$caught" ] &&
    { [ -e "$request" ] || [ -L "$request" ]; } &&
    { [ "$recovering" = 0 ] || { [ ! -e "$marker" ] && [ ! -L "$marker" ]; }; }; then
    # Ignored signals would be inherited and could not be trapped again.
    trap - TERM INT HUP EXIT
    exec 9<&-
    exec sh "$0" "$dir"
  fi
}

# --- .env ------------------------------------------------------------------

env_line() { grep -E "^$1=" "${2:-$env_file}" | tail -n 1; }

env_value() { # <key> [file, default .env]
  v=$(env_line "$1" "${2:-$env_file}")
  v=${v#*=}
  case $v in
    \"*\") v=${v#\"}; v=${v%\"} ;;
    \'*\') v=${v#\'}; v=${v%\'} ;;
  esac
  printf '%s' "$v"
}

# Replaces the KEY= lines of .env with the lines in <file>; every other line
# is kept as is. Written next to .env and renamed, so .env is never partial:
# 1 with .env untouched when the new file cannot be written in full. Runs
# with `set -e` suspended too (in && lists and the EXIT trap), so every step
# checks itself. The .env it replaces stays in .updater/.env.prev (0600).
apply_env_lines() { # <file of KEY=... lines>
  tmp=$(mktemp "$dir/.env.XXXXXX") || return 1
  if ! awk -F= 'NR == FNR { line[$1] = $0; next }
    ($1 in line) { if (!seen[$1]++) print line[$1]; next }
    { print }
    END { for (k in line) if (!seen[k]) print line[k] }' "$1" "$env_file" >"$tmp"; then
    rm -f "$tmp"
    log ".env: the new file could not be written; .env is unchanged"
    return 1
  fi
  # Only a repeated pinned line may go (each pinned key ends up once), so a
  # shorter file is a truncated one.
  if ! dups=$(awk -F= 'NR == FNR { k[$1]; next } ($1 in k) && seen[$1]++ { n++ }
    END { print n + 0 }' "$1" "$env_file") ||
    ! old_lines=$(wc -l <"$env_file") || ! new_lines=$(wc -l <"$tmp") ||
    [ ! -s "$tmp" ] || [ "$new_lines" -lt $((old_lines - dups)) ] ||
    ! chmod 0600 "$tmp"; then
    rm -f "$tmp"
    log ".env: the new file is incomplete; .env is unchanged"
    return 1
  fi
  if ! keep_copy "$env_file" "$updater/.env.prev"; then
    rm -f "$tmp"
    log ".env: .env.prev could not be written; .env is unchanged"
    return 1
  fi
  mv -f "$tmp" "$env_file" || { rm -f "$tmp"; return 1; }
}

# A complete copy of <file> at <dest> (0600 by the umask), or 1 with <dest>
# as it was.
keep_copy() { # <file> <dest>
  copy=$(mktemp "$updater/.copy.XXXXXX") || return 1
  if ! cp "$1" "$copy" || ! mv -f "$copy" "$2"; then
    rm -f "$copy"
    return 1
  fi
}

# Installs <file> as compose.yaml (0644 root), complete or not at all.
install_compose() { # <file>
  tmp=$(mktemp "$dir/.compose.XXXXXX") || return 1
  if ! cp "$1" "$tmp" || ! chmod 0644 "$tmp" ||
    { [ "$euid" -eq 0 ] && ! chown 0:0 "$tmp"; } ||
    ! mv -f "$tmp" "$dir/compose.yaml"; then
    rm -f "$tmp"
    log "compose.yaml: could not be replaced; it is unchanged"
    return 1
  fi
}

# The current version and image lines, exactly as they are in .env, and the
# current compose.yaml: what a rollback puts back.
record_previous() {
  tmp=$(mktemp "$updater/.previous.XXXXXX") || return 1
  expected=1
  for pair in $IMAGE_KEYS; do expected=$((expected + 1)); done
  if ! (
    env_line MENARA_VERSION &&
      for pair in $IMAGE_KEYS; do env_line "${pair%%:*}" || exit 1; done
  ) >"$tmp" || [ "$(wc -l <"$tmp")" -ne "$expected" ] ||
    ! keep_copy "$dir/compose.yaml" "$compose_prev"; then
    rm -f "$tmp"
    log "the previous pins could not be recorded; nothing was changed"
    return 1
  fi
  mv -f "$tmp" "$previous" || { rm -f "$tmp"; return 1; }
  pinned=1
}

# --- versions and releases ---------------------------------------------------

# Prints -1, 0 or 1. Semver order; a beta sorts before its stable release.
# Numbers compare as digit strings, so no size overflows.
version_cmp() {
  awk -v a="$1" -v b="$2" '
    function num(x, y) {
      x = "" x; y = "" y; sub(/^0+/, "", x); sub(/^0+/, "", y)
      if (length(x) != length(y)) return length(x) < length(y) ? -1 : 1
      return x < y ? -1 : (x > y ? 1 : 0)
    }
    BEGIN {
      n = split(a, p, /[.-]/); m = split(b, q, /[.-]/)
      for (i = 1; i <= 3; i++) if ((c = num(p[i], q[i])) != 0) { print c; exit }
      if (n == m) print (n == 3 ? 0 : num(p[5], q[5]))
      else print (n == 3 ? 1 : -1)
    }'
}

older() { [ "$(version_cmp "$1" "$2")" -lt 0 ]; }

# The string value of a key that occurs exactly once in a one-line JSON file
# without backslashes (so every quote delimits a string).
json_str() { # <key> <file>
  awk -v k="\"$1\":\"" '
    { s = $0; while ((i = index(s, k)) > 0) { n++; s = substr(s, i + length(k)); if (n == 1) v = s } }
    END { j = index(v, "\""); if (n != 1 || j == 0) exit 1; print substr(v, 1, j - 1) }' "$2"
}

one_line_json() { # <file> <max bytes>
  [ "$(wc -c <"$1" | tr -d ' ')" -le "$2" ] &&
    [ "$(wc -l <"$1" | tr -d ' ')" -le 1 ] &&
    ! grep -qF "\\" "$1"
}

# Validates release.json for <version> and writes its pinned .env lines.
check_release() { # <file> <version> <pin file>
  one_line_json "$1" 16384 || return 1
  [ "$(json_str version "$1")" = "$2" ] || return 1
  release_min_from=$(json_str minFrom "$1") || return 1
  matches "$release_min_from" "$VERSION_RE" || return 1
  # Restores are gated on minRestore; older releases lack it and use minFrom.
  if grep -qF '"minRestore"' "$1"; then
    release_min_restore=$(json_str minRestore "$1") || return 1
    matches "$release_min_restore" "$VERSION_RE" || return 1
  else
    release_min_restore=$release_min_from
  fi
  for asset in $RELEASE_ASSETS; do
    matches "$(json_str "$asset" "$1")" '[a-f0-9]{64}' || return 1
  done
  printf 'MENARA_VERSION=%s\n' "$2" >"$3" || return 1
  for pair in $IMAGE_KEYS; do
    img=$(json_str "${pair#*:}" "$1") || return 1
    matches "$img" "$IMAGE_RE" || return 1
    case " $STATEFUL_KEYS " in
      *" ${pair%%:*} "*) tag_version "$img" >/dev/null || return 1 ;;
    esac
    printf '%s=%s\n' "${pair%%:*}" "$img" >>"$3" || return 1
  done
}

# Downloads a release asset to <file> and checks its sha256 from release.json.
# 0: ok; 1: download failed; 3: missing (HTTP 404) or not the published file.
fetch_asset() { # <version> <asset> <sha256> <file>
  http=$(curl -sS -L --proto '=https' --proto-redir '=https' --max-time 60 \
    -o "$4" -w '%{http_code}' "$RELEASE_BASE/v$1/$2" 2>>"$log_file") || http=000
  case $http in
    200) ;;
    404) log "release v$1: $2 is missing"; return 3 ;;
    *) log "release v$1: $2 download failed (HTTP $http)"; return 1 ;;
  esac
  sum=$(sha256sum <"$4") || return 1
  if [ "${sum%% *}" != "$3" ]; then
    log "release v$1: $2 does not match its sha256 in release.json"
    return 3
  fi
}

# 0: valid, pin file written, release_min_from and release_min_restore set
# and the assets in $work/v<version>/; 1: download failed;
# 2: not published (HTTP 404); 3: invalid release.json or asset.
load_release() { # <version> <pin file>
  file=$work/release-$1.json
  log "release v$1: downloading release.json"
  http=$(curl -sS -L --proto '=https' --proto-redir '=https' --max-time 60 \
    -o "$file" -w '%{http_code}' "$RELEASE_BASE/v$1/release.json" 2>>"$log_file") || http=000
  case $http in
    200) ;;
    404) log "release v$1: not published"; return 2 ;;
    *) log "release v$1: download failed (HTTP $http)"; return 1 ;;
  esac
  if ! check_release "$file" "$1" "$2"; then
    log "release v$1: release.json is invalid"
    return 3
  fi
  mkdir -p "$work/v$1"
  for asset in $RELEASE_ASSETS; do
    rc=0
    fetch_asset "$1" "$asset" "$(json_str "$asset" "$file")" "$work/v$1/$asset" || rc=$?
    if [ "$rc" -ne 0 ]; then return "$rc"; fi
  done
}

# Loads a release or ends the run: <code when not published>.
need_release() { # <version> <pin file> <not published code>
  rc=0
  load_release "$1" "$2" || rc=$?
  case $rc in
    0) ;;
    1) finish failed releaseUnavailable ;;
    2) refuse "$3" ;;
    *) refuse invalidRelease ;;
  esac
}

# --- stateful images ---------------------------------------------------------

# The tag of a pin (name:tag@sha256:...), or 1 without one.
pin_tag() { # <pin>
  pt=${1%%@*}
  case $pt in *:*) printf '%s\n' "${pt##*:}" ;; *) return 1 ;; esac
}

# The leading dotted number of a pin's tag after an optional `v` (`18`,
# `9.2.2-alpine` -> 9.2.2, `v2.4.1` -> 2.4.1), or 1 when it has none.
tag_version() { # <pin>
  tv=$(pin_tag "$1") || return 1
  tv=$(printf '%s\n' "${tv#v}" | sed -n 's/^\([0-9][0-9]*\(\.[0-9][0-9]*\)*\).*/\1/p')
  [ -n "$tv" ] || return 1
  printf '%s\n' "$tv"
}

# Prints -1, 0 or 1 for two tag versions, compared per component (a missing
# one counts as 0) as digit strings, so no size overflows.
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

# POSTGRES_IMAGE -> postgres, for the log.
service_of() { printf '%s\n' "${1%_IMAGE}" | tr '[:upper:]' '[:lower:]'; }

pg_major() { # <pin>
  pm=$(tag_version "$1") || return 1
  printf '%s\n' "${pm%%.*}"
}

# A complete <file> with one line per stateful key, each a digest pin with a
# versioned tag, owned by us and not a symlink.
valid_stateful() { # <file>
  owned f "$1" && [ "$(wc -l <"$1")" -eq 3 ] || return 1
  for key in $STATEFUL_KEYS; do
    [ "$(grep -c "^$key=" "$1")" -eq 1 ] || return 1
    vs=$(sed -n "s/^$key=//p" "$1")
    matches "$vs" "$IMAGE_RE" && tag_version "$vs" >/dev/null || return 1
  done
}

# Installs <tmp> as stateful.env when it is valid; 1 with the old one kept.
replace_stateful() { # <tmp>
  if ! chmod 0600 "$1" || ! valid_stateful "$1" || ! mv -f "$1" "$stateful"; then
    rm -f "$1"
    log "stateful.env: could not be written; it is unchanged"
    return 1
  fi
}

# Before anything changes .env: the current stateful pins become the
# high-water when there is none yet (the first run of this updater, or a
# fresh install). One that exists but is not valid is refused, never seeded
# again: that could lower the high-water.
seed_stateful() {
  if [ -e "$stateful" ] || [ -L "$stateful" ]; then
    if ! valid_stateful "$stateful"; then
      log "instance: $stateful is not a valid high-water file"
      refuse invalidInstall
    fi
    return 0
  fi
  tmp=$(mktemp "$updater/.stateful.XXXXXX") || return 1
  for key in $STATEFUL_KEYS; do
    printf '%s=%s\n' "$key" "$(env_value "$key")"
  done >"$tmp" || { rm -f "$tmp"; return 1; }
  replace_stateful "$tmp" || return 1
  log "stateful.env: the current stateful images are the high-water"
}

# Makes <pin> the high-water of <key> when its tag sorts higher, or the same
# with another pin (a rebuilt image).
raise_stateful() { # <key> <pin>
  high=$(env_value "$1" "$stateful")
  new_v=$(tag_version "$2") || return 1
  high_v=$(tag_version "$high") || return 1
  c=$(tag_cmp "$new_v" "$high_v") || return 1
  case $c in -1 | 0 | 1) ;; *) return 1 ;; esac
  if [ "$c" -lt 0 ] || [ "$2" = "$high" ]; then return 0; fi
  tmp=$(mktemp "$updater/.stateful.XXXXXX") || return 1
  if ! awk -F= -v k="$1" -v l="$1=$2" '$1 == k { print l; next } { print }' \
    "$stateful" >"$tmp"; then
    rm -f "$tmp"
    log "stateful.env: could not be written; it is unchanged"
    return 1
  fi
  replace_stateful "$tmp" || return 1
  log "$(service_of "$1"): $(pin_tag "$2") is the new high-water"
}

# The pinned images in .env are pulled and about to start: once started they
# may write their volumes, so they become the high-water. Postgres only within
# its major.
raise_pulled() {
  for key in VALKEY_IMAGE GARAGE_IMAGE; do
    raise_stateful "$key" "$(env_value "$key")" || return 1
  done
  pg_pin=$(env_value POSTGRES_IMAGE)
  pg_new=$(pg_major "$pg_pin") || return 1
  pg_high=$(pg_major "$(env_value POSTGRES_IMAGE "$stateful")") || return 1
  c=$(tag_cmp "$pg_new" "$pg_high") || return 1
  case $c in -1 | 0 | 1) ;; *) return 1 ;; esac
  if [ "$c" -eq 0 ]; then
    raise_stateful POSTGRES_IMAGE "$pg_pin" || return 1
  fi
}

# In <pin file>, every stateful pin whose tag sorts below the high-water is
# replaced by the high-water pin. The file is replaced as a complete one.
filter_pins() { # <pin file>
  keep=$work/keep.env
  : >"$keep" || return 1
  for key in $STATEFUL_KEYS; do
    want=$(env_value "$key" "$1")
    [ -n "$want" ] || continue
    high=$(env_value "$key" "$stateful")
    high_v=$(tag_version "$high") || return 1
    want_v=$(tag_version "$want") || want_v=
    c=-1
    if [ -n "$want_v" ]; then
      c=$(tag_cmp "$want_v" "$high_v") || return 1
      case $c in -1 | 0 | 1) ;; *) return 1 ;; esac
    fi
    if [ "$c" -lt 0 ]; then
      log "$(service_of "$key"): keeping $(pin_tag "$high"); the target pins $(pin_tag "$want" || echo none)"
      printf '%s=%s\n' "$key" "$high" >>"$keep" || return 1
    fi
  done
  [ -s "$keep" ] || return 0
  tmp=$(mktemp "${1%/*}/.pins.XXXXXX") || return 1
  if ! awk -F= 'NR == FNR { line[$1] = $0; next }
    ($1 in line) { print line[$1]; next }
    { print }' "$keep" "$1" >"$tmp" ||
    [ "$(wc -l <"$tmp")" -ne "$(wc -l <"$1")" ] || ! mv -f "$tmp" "$1"; then
    rm -f "$tmp"
    log "the pins could not be filtered; nothing was changed"
    return 1
  fi
}

# --- steps -------------------------------------------------------------------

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

compose_up() { run_logged docker compose up -d --wait --wait-timeout "$WAIT_TIMEOUT"; }

# Puts previous.env and compose.yaml.prev back and starts them; 0 when that
# version is healthy. A Postgres upgrade's marker goes only then: the old
# cluster runs again.
restore_previous() {
  log "putting the previous images and compose.yaml back"
  step=rollback
  write_status running
  filter_pins "$previous" && apply_env_lines "$previous" &&
    install_compose "$compose_prev" && compose_up &&
    healthy "$(env_value MENARA_VERSION)" && clear_marker
}

# App and terminal stopped for a Postgres upgrade, before anything was
# pinned: start them again on the unchanged pins.
start_stopped() {
  if [ "$stopped" = 1 ]; then
    stopped=0
    log "starting Menara again; nothing was changed"
    compose_up || log "Menara did not come back up"
  fi
}

# finish, with app and terminal started again first.
abort() { # <state> [code]
  start_stopped
  finish "$@"
}

# Ends the run after a failed step: rolled_back, or rollbackFailed.
rollback() { # <failed step>
  log "$1 failed"
  if restore_previous; then finish rolled_back "${1}Failed"; fi
  finish failed rollbackFailed
}

# `menara restore` exit 3: refused before any write (lib/updates/request.ts),
# so the previous images go back. Its errorCode is kept when it is known.
restore_refused() {
  restore_invoked=0
  code=$(sed -n 's/.*"errorCode":"\([A-Za-z0-9_]*\)".*/\1/p' "$work/out" | tail -n 1)
  case $code in
    restoreChecksumMismatch | restoreKeyMismatch | restoreNotFound | restoreVersionMismatch) ;;
    *) code=restoreRefused ;;
  esac
  log "restore refused ($code); the database is untouched"
  if restore_previous; then finish rolled_back "$code"; fi
  finish failed rollbackFailed
}

# After `menara restore` ran, the data is no longer the previous version's,
# so nothing is rolled back: the restore version is started again and the run
# fails with restoreFailed (the safety backup in the status undoes it). A
# restore that moved Postgres to a newer major committed it (high-water
# raised, marker gone) as soon as `menara restore` succeeded, so writes on the
# new major are never dropped by a later rollback to the old cluster. Until
# then the old major's cluster still holds the exact pre-restore database, so
# the previous images go back on it (the marker goes with them); the run is
# still restoreFailed, since the restore may have mirrored Garage already.
restore_failed() { # <failed step>
  if pg_raise_uncommitted; then
    log "$1 failed after the restore started; returning to the previous images and the old Postgres cluster"
    if restore_previous; then finish failed restoreFailed; fi
    finish failed rollbackFailed
  fi
  log "$1 failed after the restore started; starting version $version again"
  compose_up || log "Menara did not come back up"
  finish failed restoreFailed
}

# 0 while a restore that raises the Postgres major is not committed: the
# high-water still names another major than the new one.
pg_raise_uncommitted() {
  [ "$pg_raise" = 1 ] || return 1
  hw=$(pg_major "$(env_value POSTGRES_IMAGE "$stateful")") || return 1
  [ "$hw" != "$pg_new" ]
}

# Installs the update.sh of <version> (downloaded and checked with its
# release) for the next run. The running script keeps its own file open, so
# the rename does not disturb it. A failure only leaves the current one.
refresh_updater() { # <version>
  tmp=$(mktemp "$updater/.update.sh.XXXXXX") || tmp=
  if [ -n "$tmp" ] && cp "$work/v$1/update.sh" "$tmp" && chmod 0700 "$tmp" &&
    mv -f "$tmp" "$updater/update.sh"; then
    log "updater: update.sh of v$1 installed for the next run"
  else
    if [ -n "$tmp" ]; then rm -f "$tmp"; fi
    log "updater: update.sh of v$1 could not be installed; the current one stays"
  fi
}

# Steps 5-7: pin and pull; rollback on failure.
pin_and_pull() { # <version> <pin file>
  set_step pull
  filter_pins "$2"
  apply_env_lines "$2"
  install_compose "$work/v$1/compose.yaml"
  run_logged docker compose pull || rollback pull
  raise_pulled
}

# Steps 8-10: migrate, up, health; rollback on failure.
start_pinned() { # <version>
  set_step migrate
  run_logged docker compose run --rm migrate || rollback migrate
  set_step up
  compose_up || rollback up
  set_step health
  healthy "$1" || rollback health
}

# Steps 5-10: record, pin, pull, migrate, up, health; rollback on failure.
pin_and_start() { # <version> <pin file>
  record_previous
  # After a restore, previous.env now holds the restored version: from here a
  # failure rolls back to it (never to the images from before the restore).
  restore_invoked=0
  pin_and_pull "$@"
  start_pinned "$1"
}

# `run --no-deps`: a one-shot app container must never start `migrate` (its
# dependency) against the live database.
backup() { # <trigger> [--keep-local]
  set_step backup
  if ! run_logged docker compose run --rm --no-deps app menara backup run --trigger "$@"; then
    code=$(sed -n 's/.*"errorCode":"\([A-Za-z0-9_]*\)".*/\1/p' "$work/out" | tail -n 1)
    if [ -n "$code" ]; then log "backup error code: $code"; fi
    abort failed backupFailed
  fi
}

# A key in the local backups dir (`<instance>/<name>/`, restorable as
# local:<key>) from the app's output: no `..`, at most 511 characters, no
# `local:` of its own.
valid_local_key() { # <key>
  case $1 in *..* | local:*) return 1 ;; esac
  [ "${#1}" -le 511 ] && matches "$1" "$OBJECT_KEY_RE"
}

# The local copy (localObjectKey) named by the backup CLI's result line in
# $work/out, checked like any other untrusted JSON: sets backup_id (empty
# when unusable) and backup_key; 1 when the line is unusable or has no local
# copy.
local_backup() {
  grep -E '^\{"id":' "$work/out" | tail -n 1 >"$work/backup.json"
  one_line_json "$work/backup.json" 4096 || return 1
  id=$(json_str id "$work/backup.json") || id=
  key=$(json_str localObjectKey "$work/backup.json") || return 1
  valid_local_key "$key" || return 1
  matches "$id" '[A-Za-z0-9_-]{1,64}' || id=
  backup_id=$id
  backup_key=$key
}

# App and terminal before a new Postgres major's cluster is made, with the
# marker written: removed, not stopped, since Docker (and podman-restart)
# starts a stopped `restart: always` container again at boot, and after a
# power loss it would run on the half-loaded new cluster until the boot run
# rolls back. Every way back (compose_up) recreates them. Before the marker
# they are only stopped: the boot run then has nothing to recover, and the
# runtime starting them again on the unchanged old cluster is what brings
# Menara back. One gap stays on purpose: a raising restore that loses power
# after its commit (marker cleared) and before compose_up leaves them
# removed, so Menara stays down, status interrupted, until an operator runs
# `docker compose up -d`. The old app on the restored new-major database
# would be worse, and the boot run never starts containers on its own.
remove_app() {
  run_logged docker compose rm --stop --force app terminal || rollback stop
}

# The pre-restore backup, so the UI can offer to undo the restore. Its local
# copy (always kept for trigger `restore`) is what the status names: undoing
# a restore must not depend on the restored database's destination settings.
remember_safety_backup() {
  local_backup || return 1
  safety_id=$backup_id
  safety_location=local
  safety_key=$backup_key
  log "safety backup: local:$backup_key"
}

# A restore that raises the Postgres major, of an S3 backup: the running
# images copy it into the local backups dir (the destination is read from the
# current database), checked like any other untrusted result line, and the
# restore reads that copy (sets restore_key). App and terminal stop first, so
# no backup of theirs prunes the copy before the restore reads it. Refused
# with nothing pinned (and Menara started again) when it fails.
fetch_backup() {
  stopped=1
  run_logged docker compose stop app terminal || abort failed stopFailed
  if ! run_logged docker compose run --rm --no-deps app menara backup fetch "$object_key"; then
    code=$(sed -n 's/.*"errorCode":"\([A-Za-z0-9_]*\)".*/\1/p' "$work/out" | tail -n 1)
    case $code in
      restoreChecksumMismatch | restoreNotFound) ;;
      *) code=restoreNotFound ;;
    esac
    log "fetch: the backup could not be copied here ($code)"
    abort refused "$code"
  fi
  grep -E '^\{"status":"fetched",' "$work/out" | tail -n 1 >"$work/fetch.json"
  if ! one_line_json "$work/fetch.json" 4096 ||
    ! key=$(json_str localObjectKey "$work/fetch.json") || ! valid_local_key "$key"; then
    log "fetch: no usable result line"
    abort refused restoreNotFound
  fi
  restore_key=local:$key
  log "fetch: restoring from $restore_key"
}

# 0 when the target pins a newer Postgres major than .env (pg_old, pg_new).
postgres_major_up() { # <pin file>
  pg_old=$(pg_major "$(env_value POSTGRES_IMAGE)") || return 1
  pg_new=$(pg_major "$(env_value POSTGRES_IMAGE "$1")") || return 1
  c=$(tag_cmp "$pg_new" "$pg_old") || c=
  case $c in
    -1 | 0 | 1) ;;
    *)
      log "postgres: the majors $pg_old and $pg_new could not be compared"
      finish failed updaterError
      ;;
  esac
  [ "$c" -gt 0 ]
}

# The Postgres volume has room for a second cluster: free >= 1.5 x used +
# 1 GiB. 1 when not, or when the probe's output is unusable.
postgres_disk_room() {
  run_logged docker compose run --rm --no-deps --entrypoint sh postgres -c "$PG_SPACE" ||
    return 1
  space=$(grep -Ex '[0-9]{1,15} [0-9]{1,15}' "$work/out" | tail -n 1)
  if [ -z "$space" ]; then
    log "postgres: the disk probe printed no usable sizes"
    return 1
  fi
  used=${space% *}
  free=${space#* }
  need=$((used * 3 / 2 + PG_SPACE_MARGIN_KIB))
  log "postgres: volume uses $used KiB, $free KiB free, $need KiB needed"
  [ "$free" -ge "$need" ]
}

# The cluster of the new Postgres major pinned in .env, made before its first
# start (PG_INIT); 0 when it already exists.
init_postgres_cluster() {
  run_logged docker compose run --rm --no-deps --entrypoint bash postgres -c "$PG_INIT"
}

# The marker for the boot run: an upgrade from <from> may have left a
# half-loaded new cluster. Complete or not at all.
write_marker() {
  tmp=$(mktemp "$updater/.marker.XXXXXX") || return 1
  if ! printf 'from=%s\n' "$from" >"$tmp" || ! mv -f "$tmp" "$marker"; then
    rm -f "$tmp"
    log "postgres: $marker could not be written"
    return 1
  fi
}

# The marker exactly as write_marker leaves it (from= a release version).
valid_marker() {
  owned f "$marker" && [ "$(wc -c <"$marker")" -le 64 ] &&
    [ "$(wc -l <"$marker")" -eq 1 ] && matches "$(cat "$marker")" "from=$VERSION_RE"
}

# previous.env and compose.yaml.prev as record_previous leaves them: our own
# files, one line per pinned key, the version and digest pins valid.
valid_previous() {
  owned f "$previous" && owned f "$compose_prev" || return 1
  expected=1
  for pair in $IMAGE_KEYS; do expected=$((expected + 1)); done
  [ "$(wc -l <"$previous")" -eq "$expected" ] &&
    [ "$(grep -c '^MENARA_VERSION=' "$previous")" -eq 1 ] &&
    matches "$(env_value MENARA_VERSION "$previous")" "$VERSION_RE" || return 1
  for pair in $IMAGE_KEYS; do
    [ "$(grep -c "^${pair%%:*}=" "$previous")" -eq 1 ] &&
      matches "$(env_value "${pair%%:*}" "$previous")" "$IMAGE_RE" || return 1
  done
}

# A run with the marker left by one that never finished (SIGKILL, power
# loss): the new Postgres may have started on a half-loaded cluster, and
# `restart: always` keeps it running (this updater removes app and terminal
# first, so nothing serves it; a marker from an older updater left them only
# stopped). Back to the previous images and the old major's cluster, before
# anything else. Without a way back, the marker stays for an operator.
recover_upgrade() {
  if valid_marker; then
    log "postgres: an upgrade from $(sed -n 's/^from=//p' "$marker") did not finish; returning to the previous images"
  else
    log "postgres: the upgrade marker is not valid; an upgrade may not have finished"
  fi
  if ! valid_previous; then
    log "postgres: no valid previous images to return to; the server needs an operator"
    finish failed rollbackFailed
  fi
  if ! valid_stateful "$stateful"; then
    log "postgres: $stateful is not a valid high-water file; the server needs an operator"
    finish failed rollbackFailed
  fi
  check_instance
  # The status reads "update from <previous> to <interrupted target>".
  from=$(env_value MENARA_VERSION "$previous")
  pinned=1
  if restore_previous; then finish rolled_back interrupted; fi
  finish failed rollbackFailed
}

# 1 when the marker is still there afterwards.
clear_marker() {
  if [ -e "$marker" ] || [ -L "$marker" ]; then
    rm -f "$marker" 2>/dev/null || true
  fi
  if [ -e "$marker" ] || [ -L "$marker" ]; then
    log "postgres: $marker could not be removed"
    return 1
  fi
}

# An update to a newer Postgres major: app and terminal stop before the
# backup (nothing is written after the dump), whose local copy is loaded into
# the new major's empty cluster (made first); any failure from the pins on
# rolls back to the old major and its untouched cluster. Once the marker is
# written they are removed (remove_app).
upgrade_postgres() { # <version> <pin file>
  log "postgres: upgrading from major $pg_old to $pg_new"
  set_step backup
  stopped=1
  run_logged docker compose stop app terminal || abort failed stopFailed
  if ! postgres_disk_room; then
    log "postgres: not enough free disk for a second cluster"
    abort refused insufficientDisk
  fi
  backup update --keep-local
  if ! local_backup; then
    log "upgrade backup: no usable local copy"
    abort failed backupFailed
  fi
  upgrade_key=$backup_key
  log "upgrade backup: local:$upgrade_key"
  record_previous
  stopped=0
  write_marker || rollback postgresUpgrade
  remove_app
  pin_and_pull "$@"
  set_step postgresUpgrade
  init_postgres_cluster || rollback postgresUpgrade
  run_logged docker compose up -d --wait --wait-timeout "$WAIT_TIMEOUT" postgres ||
    rollback postgresUpgrade
  run_logged docker compose run --rm --no-deps app menara restore --database-only "local:$upgrade_key" ||
    rollback postgresUpgrade
  start_pinned "$1"
  # A failure to raise the high-water would let a later rollback start the
  # old major on stale data, so it rolls back now instead.
  raise_stateful POSTGRES_IMAGE "$(env_value POSTGRES_IMAGE)" || rollback postgresUpgrade
  # Committed: a marker that cannot go is an operator case (a rollback would
  # fail on it too), not a reason to leave the new major.
  clear_marker || finish failed updaterError
  log "postgres: the old cluster /var/lib/postgresql/$pg_old/docker is kept; remove it by hand once you no longer need it"
}

update() {
  pin=$work/pin-target.env
  need_release "$version" "$pin" releaseNotFound
  if older "$from" "$release_min_from"; then refuse belowMinFrom; fi
  if older "$version" "$from"; then refuse downgrade; fi
  if postgres_major_up "$pin"; then
    pg_upgrade=1
    upgrade_postgres "$version" "$pin"
  else
    backup update
    pin_and_start "$version" "$pin"
  fi
  refresh_updater "$version"
  step="done"
  finish succeeded
}

# Restores under the backup's version, then updates to the running one when
# that is newer. No downgrade check: the database is replaced. A safety
# backup comes first; a failure once `menara restore` ran is restoreFailed
# (not rolled back: the data has changed, except on the old Postgres cluster
# of a restore that raises the major and is not committed yet).
restore() {
  pin_backup=$work/pin-backup.env
  if older "$from" "$version"; then
    # Newer than this instance: allowed only for a published release.
    need_release "$version" "$pin_backup" backupTooNew
  else
    need_release "$version" "$pin_backup" releaseNotFound
  fi
  continue_to=
  if older "$version" "$from"; then
    continue_to=$from
    pin_current=$work/pin-current.env
    need_release "$from" "$pin_current" releaseNotFound
    if older "$version" "$release_min_restore"; then refuse belowMinFrom; fi
  fi
  # The backup's release pins a newer Postgres major: the restore loads into
  # its empty cluster, and the old one stays for a rollback.
  pg_raise=0
  if postgres_major_up "$pin_backup"; then
    pg_raise=1
    set_step backup
    if ! postgres_disk_room; then
      log "postgres: not enough free disk for a second cluster"
      abort refused insufficientDisk
    fi
  fi

  # Taken by the running images, before anything changes.
  backup restore
  if ! remember_safety_backup; then
    # Never restore without a way back.
    log "safety backup: no usable result line"
    finish failed backupFailed
  fi
  restore_key=$object_key
  if [ "$pg_raise" = 1 ]; then
    case $object_key in local:*) ;; *) fetch_backup ;; esac
  fi
  record_previous
  stopped=0
  if [ "$pg_raise" = 1 ]; then
    log "postgres: the backup's release moves from major $pg_old to $pg_new"
    write_marker || rollback postgresUpgrade
  fi
  set_step pull
  filter_pins "$pin_backup"
  apply_env_lines "$pin_backup"
  install_compose "$work/v$version/compose.yaml"
  run_logged docker compose pull || rollback pull
  raise_pulled
  set_step restore
  if [ "$pg_raise" = 1 ]; then
    remove_app
    init_postgres_cluster || rollback postgresUpgrade
    run_logged docker compose up -d --wait --wait-timeout "$WAIT_TIMEOUT" postgres ||
      rollback postgresUpgrade
  else
    run_logged docker compose stop app terminal || rollback stop
  fi
  restore_invoked=1
  rc=0
  run_logged docker compose run --rm --no-deps app menara restore "$restore_key" || rc=$?
  if [ "$rc" -eq 3 ]; then
    restore_refused
  elif [ "$rc" -ne 0 ]; then
    restore_failed restore
  fi
  if [ "$pg_raise" = 1 ]; then
    # The data is in the new major's cluster now: committed, so a later
    # failure is restoreFailed on the new major, never a silent return to
    # the old cluster. A commit that fails goes back to the images (and the
    # untouched cluster) from before the restore (restore_failed).
    raise_stateful POSTGRES_IMAGE "$(env_value POSTGRES_IMAGE)" ||
      restore_failed restore
    clear_marker || restore_failed restore
    log "postgres: the old cluster /var/lib/postgresql/$pg_old/docker is kept; remove it by hand once you no longer need it"
  fi
  set_step up
  compose_up || restore_failed up
  set_step health
  healthy "$version" || restore_failed health
  restored=1

  if [ -n "$continue_to" ]; then
    # From here on, a rollback returns to the restored version.
    from=$version
    log "restored under $version; updating to $continue_to"
    pin_and_start "$continue_to" "$pin_current"
  fi
  refresh_updater "${continue_to:-$version}"
  step="done"
  finish succeeded
}

# The instance: running version, pinned lines and the health endpoint
# (sets http_port and host); refused as invalidInstall otherwise.
check_instance() {
  if [ ! -f "$env_file" ] || [ -L "$env_file" ]; then log "instance: $env_file is missing"; refuse invalidInstall; fi
  [ -f "$dir/compose.yaml" ] || { log "instance: $dir/compose.yaml is missing"; refuse invalidInstall; }
  [ -n "$from" ] || { log "instance: MENARA_VERSION in .env is not a release version"; refuse invalidInstall; }
  for pair in $IMAGE_KEYS; do
    matches "$(env_value "${pair%%:*}")" "$IMAGE_RE" ||
      { log "instance: ${pair%%:*} in .env is not pinned by digest"; refuse invalidInstall; }
  done
  for key in $STATEFUL_KEYS; do
    tag_version "$(env_value "$key")" >/dev/null ||
      { log "instance: $key in .env has no version tag"; refuse invalidInstall; }
  done
  http_port=$(env_value MENARA_HTTP_PORT)
  http_port=${http_port:-8080}
  host=$(env_value BETTER_AUTH_URL)
  host=${host#*://}
  host=${host%%/*}
  host=${host%%:*}
  matches "$http_port" '[0-9]{1,5}' || { log "instance: MENARA_HTTP_PORT is not a port"; refuse invalidInstall; }
  matches "$host" '[A-Za-z0-9.-]{1,253}' || { log "instance: no hostname in BETTER_AUTH_URL"; refuse invalidInstall; }
}

# Sets action, version (and object_key); returns 1 for anything else.
read_request() { # <file>
  req_key=
  if [ -L "$1" ] || [ ! -f "$1" ]; then return 1; fi
  content=$(dd if="$1" bs=4096 count=1 2>/dev/null) || return 1
  [ "${#content}" -lt 4096 ] || return 1
  if matches "$content" "\\{\"action\":\"update\",\"version\":\"$VERSION_RE\",$REQUESTED_RE\\}"; then
    req_action=update
  elif matches "$content" "\\{\"action\":\"restore\",\"objectKey\":\"$OBJECT_KEY_RE\",\"version\":\"$VERSION_RE\",$REQUESTED_RE\\}"; then
    req_action=restore
    req_key=$(printf '%s\n' "$content" | sed 's/^{"action":"restore","objectKey":"\([^"]*\)".*/\1/')
    case $req_key in *..*) return 1 ;; esac
    key_path=${req_key#local:}
    [ "${#key_path}" -le 511 ] || return 1
  else
    return 1
  fi
  version=$(printf '%s\n' "$content" | sed 's/.*"version":"\([^"]*\)".*/\1/')
  action=$req_action
  object_key=${req_key:-}
}

# --- main --------------------------------------------------------------------

[ $# -eq 1 ] || die "usage: update.sh <install dir>"
dir=$1
case $dir in /*) ;; *) die "the install dir must be an absolute path" ;; esac
updates=$dir/updates
env_file=$dir/.env
if [ -L "$updates" ] || [ ! -d "$updates" ]; then die "$updates is not a directory"; fi
cd "$dir"
umask 077
euid=$(id -u)
running=0
final=0
pinned=0
restore_invoked=0
restored=0
pg_upgrade=0
pg_raise=0
stopped=0
recovering=0
caught=
work=
request=$updates/request.json
# Out of the app's reach ($dir is 0755 root; the app only mounts updates/
# and backups/).
updater=$dir/.updater
previous=$updater/previous.env
compose_prev=$updater/compose.yaml.prev
stateful=$updater/stateful.env
marker=$updater/postgres-upgrade.pending

if [ -L "$updater" ] || { [ -e "$updater" ] && [ ! -d "$updater" ]; }; then
  die "$updater is not a directory"
fi
[ -d "$updater" ] || mkdir "$updater" || die "cannot create $updater"
chmod 0700 "$updater"

# Sticky: the app may create its request but not rename or delete what root
# writes here.
chmod 1770 "$updates"
own "$updates"

# 1. One run at a time; a second one leaves everything alone.
lock=$updater/.lock
[ -f "$lock" ] || : >"$lock" || die "cannot create $lock"
exec 9<"$lock"
flock -n 9 || exit 0

# A run that ended without its EXIT trap (SIGKILL, power loss) left its
# status "running"; with the lock held nothing runs, so it is recorded as
# interrupted. The boot run (menara-updater@.service is wanted by
# multi-user.target) does this even when no request waits.
status_file=$updates/status.json
if owned f "$status_file" && grep -q '"state":"running","code":null,' "$status_file"; then
  stale=$(mktemp "$updates/.status.XXXXXX") || die "cannot write $status_file"
  if sed -e 's/"state":"running","code":null,/"state":"failed","code":"interrupted",/' \
    -e "s/\"finishedAt\":null,/\"finishedAt\":\"$(now)\",/" "$status_file" >"$stale" &&
    grep -q '"logTail":\[.*\]}$' "$stale" && chmod 0640 "$stale" && own "$stale"; then
    replace_status "$stale" || true
  else
    rm -f "$stale"
  fi
fi

# A Postgres upgrade that never finished comes first, request or not.
if [ -e "$marker" ] || [ -L "$marker" ]; then
  recovering=1
elif [ ! -e "$request" ] && [ ! -L "$request" ]; then
  exit 0
fi

logs=$updates/logs
if ! owned d "$logs"; then
  rm -rf "$logs"
  mkdir "$logs" || die "cannot create $logs"
fi
chmod 0750 "$logs"
own "$logs"

run_id=$(date -u +%Y%m%dT%H%M%SZ)-$(od -An -N4 -tx1 /dev/urandom | tr -d ' \n')
started_at=$(now)
finished_at=
action=
version=
object_key=
from=
safety_id=
safety_location=
safety_key=
step=validate
work=$(mktemp -d)
trap on_exit EXIT
trap 'caught=TERM; exit 143' TERM
trap 'caught=INT; exit 130' INT
trap 'caught=HUP; exit 129' HUP
log_file=$logs/$run_id.log
: >"$log_file"
chmod 0640 "$log_file"
own "$log_file"

if [ -f "$env_file" ]; then
  from=$(env_value MENARA_VERSION)
  matches "$from" "$VERSION_RE" || from=
fi
if [ "$recovering" = 1 ]; then
  # The interrupted update, to the version .env pins now. A waiting request
  # stays for the run after this one.
  action=update
  version=$from
  running=1
  log "run $run_id started"
  write_status running
  recover_upgrade
fi
# Consumed, so it cannot be replayed; kept next to the log.
mv -f "$request" "$logs/$run_id.request.json"
running=1
log "run $run_id started"
write_status running

# 2. The request.
if ! read_request "$logs/$run_id.request.json"; then
  log "request: not a valid update or restore request"
  refuse invalidRequest
fi
log "request: $action to $version${object_key:+ from $object_key}"

check_instance

seed_stateful

if [ "$action" = restore ]; then restore; else update; fi
