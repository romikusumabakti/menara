import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  serializeUpdateRequest,
  type UpdateRequest,
  updateRequestSchema,
  updateStatusSchema,
} from "@/lib/updates/request";
import { hostTools, lintToolAvailable } from "../support/host-tools";

// ops/install/update.sh runs as root on the host. Here it runs as the test
// user under `sh` against a temp install dir, with stub `docker`, `curl`,
// `sleep` and `id` on PATH next to plain host tools only (support/host-tools),
// so no host probe reaches the machine running the tests. The docker stub
// reads MENARA_VERSION from ./.env (compose's working dir) on every call, so
// the log shows which release each step ran under; `up` "deploys" that
// version, and the health stub reports it. Each release's compose.yaml starts
// with `# compose v<version>`: a call made with a compose.yaml of another
// release than .env's is marked `compose=<v>`.

const SCRIPT = join(__dirname, "..", "..", "ops/install/update.sh");
/** The one-off container that makes a new Postgres major's cluster. */
const PG_INIT_CALL =
  "docker compose run --rm --no-deps --entrypoint bash postgres -c ";
const SECRET = "secrets-key-Zq9!do-not-log";

const STUB_DOCKER = `#!/bin/sh
v=$(sed -n 's/^MENARA_VERSION=//p' ./.env)
c=$(sed -n 's/^# compose v//p' ./compose.yaml)
# One line per call (PG_INIT has several).
args=$(printf '%s' "$*" | tr '\\n' ' ')
if [ "$c" = "$v" ]; then
  printf 'docker %s [%s]\\n' "$args" "$v" >> "$STUB_LOG"
else
  printf 'docker %s [%s] compose=%s\\n' "$args" "$v" "$c" >> "$STUB_LOG"
fi
case "$*" in
  "compose run --rm --no-deps app menara backup run --trigger "*) step=backup ;;
  "compose pull") step=pull ;;
  "compose run --rm migrate") step=migrate ;;
  "compose up -d --wait --wait-timeout 180") step=up ;;
  "compose stop app terminal") step=stop ;;
  "compose rm --stop --force app terminal") step=rm ;;
  "compose up -d --wait --wait-timeout 180 postgres") step=pgup ;;
  "compose run --rm --no-deps --entrypoint sh postgres -c "*) step=disk ;;
  "compose run --rm --no-deps --entrypoint bash postgres -c "*) step=pginit ;;
  "compose run --rm --no-deps app menara backup fetch "*) step=fetch ;;
  "compose run --rm --no-deps app menara restore --database-only "*) step=pgload ;;
  "compose run --rm --no-deps app menara restore "*) step=restore ;;
  *) echo "unexpected docker call" >&2; exit 99 ;;
esac
if [ "$step" = "\${STUB_SNAPSHOT:-}" ]; then
  cp updates/status.json "$STUB_STATE/snapshot.json"
  cp ./.env "$STUB_STATE/snapshot.env"
  if [ -f .updater/postgres-upgrade.pending ]; then
    cp .updater/postgres-upgrade.pending "$STUB_STATE/snapshot.marker"
  fi
fi
# A request written while this run is busy.
if [ "$step" = up ] && [ -n "\${STUB_NEW_REQUEST:-}" ] && [ ! -e "$STUB_STATE/new-request" ]; then
  : > "$STUB_STATE/new-request"
  cp "$STUB_NEW_REQUEST" updates/request.json
fi
if [ "$step" = "\${STUB_NOISY:-}" ]; then
  printf '\\033[1;31mred alert\\033[0m \\033]0;title\\007done\\n'
  printf 'x%0200d\\n' 0 | sed 's/0/é/g'
fi
# A power loss or SIGKILL while a step is running: no EXIT trap.
if [ "$step" = "\${STUB_SIGKILL:-}" ]; then
  kill -KILL "$PPID"
  exit 137
fi
# What systemd does on stop or timeout: TERM while a step is running.
if [ "$step" = "\${STUB_KILL:-}" ] || [ "$step@$v" = "\${STUB_KILL:-}" ]; then
  kill -TERM "$PPID"
  sleep 1
  exit 1
fi
if [ "$step" = "\${STUB_FAIL:-}" ] && [ ! -e "$STUB_STATE/failed-$step" ]; then
  : > "$STUB_STATE/failed-$step"
  if [ "$step" = backup ]; then
    echo '{"id":null,"status":"alreadyRunning","location":"local","objectKey":null,"errorCode":"backupAlreadyRunning"}'
  fi
  if [ "$step" = fetch ]; then
    echo '{"status":"failed","localObjectKey":null,"errorCode":"restoreChecksumMismatch"}'
  fi
  echo "$step went wrong" >&2
  exit 1
fi
if [ "$step" = restore ] && [ -n "\${STUB_RESTORE_REFUSE:-}" ]; then
  echo '{"status":"refused","errorCode":"'"$STUB_RESTORE_REFUSE"'"}'
  exit 3
fi
case "$*" in
  *"--trigger restore") if [ -n "\${STUB_BACKUP_GARBLED:-}" ]; then echo 'backup done'; exit 0; fi ;;
esac
case $step in
  backup)
    if [ -n "\${STUB_BACKUP_NO_LOCAL:-}" ]; then local_key=null; else local_key='"menara/2026-11-09T100000.000Z-abcdef-'"$v"'/"'; fi
    echo '{"id":"0195f0c2-0000-7abc-8def-0123456789ab","status":"succeeded","location":"s3","objectKey":"menara-backups/menara/2026-11-09T100000.000Z-abcdef-'"$v"'/","localObjectKey":'"$local_key"',"errorCode":null}' ;;
  up) printf '%s' "$v" > "$STUB_STATE/deployed" ;;
  disk) printf '%s\\n' "\${STUB_DISK:-1000 100000000}" ;;
  fetch)
    # The fetched copy keeps the S3 backup's folder name.
    name=\${*##* }; name=\${name%/}; name=\${name##*/}
    if [ -n "\${STUB_FETCH_OUT:-}" ]; then
      printf '%s\\n' "$STUB_FETCH_OUT"
    else
      echo '{"status":"fetched","localObjectKey":"menara/'"$name"'/","errorCode":null}'
    fi ;;
esac
exit 0
`;

const STUB_CURL = `#!/bin/sh
out=; host=; url=
while [ $# -gt 0 ]; do
  case $1 in
    -o) out=$2; shift ;;
    -H) host=$2; shift ;;
    -w|--max-time|--proto|--proto-redir) shift ;;
    -*) ;;
    *) url=$1 ;;
  esac
  shift
done
printf 'curl %s %s\\n' "$url" "$host" >> "$STUB_LOG"
case $url in
  https://github.com/romikusumabakti/menara/releases/download/v*/release.json)
    ver=\${url#*/download/v}; ver=\${ver%%/*}
    if [ -f "$STUB_RELEASES/$ver.json" ]; then
      cp "$STUB_RELEASES/$ver.json" "$out"; printf 200
    else
      printf 'Not Found' > "$out"; printf 404
    fi ;;
  https://github.com/romikusumabakti/menara/releases/download/v*/compose.yaml | https://github.com/romikusumabakti/menara/releases/download/v*/update.sh)
    rest=\${url#*/download/v}; ver=\${rest%%/*}; asset=\${rest#*/}
    if [ -f "$STUB_RELEASES/$ver/$asset" ]; then
      cp "$STUB_RELEASES/$ver/$asset" "$out"; printf 200
    else
      printf 'Not Found' > "$out"; printf 404
    fi ;;
  http://127.0.0.1:8080/api/health)
    d=$(cat "$STUB_STATE/deployed")
    if [ "$host" != "Host: app.example.test" ] || [ "$d" = "\${STUB_HEALTH_FAIL_VERSION:-}" ]; then
      printf 'bad gateway' > "$out"; printf 502
    else
      printf '{"ok":true,"version":"%s"}' "$d" > "$out"; printf 200
    fi ;;
  *) exit 6 ;;
esac
`;

const IMAGE_KEYS = {
  MENARA_IMAGE: ["app", "ghcr.io/romikusumabakti/menara"],
  POSTGRES_IMAGE: ["postgres", "docker.io/library/postgres"],
  VALKEY_IMAGE: ["valkey", "docker.io/valkey/valkey"],
  GARAGE_IMAGE: ["garage", "docker.io/dxflrs/garage"],
  IMGPROXY_IMAGE: ["imgproxy", "ghcr.io/imgproxy/imgproxy"],
  CADDY_IMAGE: ["caddy", "docker.io/library/caddy"],
} as const;

function image(name: string, version: string) {
  const digest = createHash("sha256")
    .update(`${name}@${version}`)
    .digest("hex");
  return `${name}:${version}@sha256:${digest}`;
}

type StatefulService = "postgres" | "valkey" | "garage";
/** Per release version: the stateful tags it pins instead of the defaults. */
type StatefulTags = Record<string, Partial<Record<StatefulService, string>>>;

// Stateful images carry their own tag, independent of the Menara version, so
// two releases pin the same image (same digest) unless one overrides it.
const STATEFUL_TAGS: Record<StatefulService, string> = {
  postgres: "18",
  valkey: "8.1.4-alpine",
  garage: "v2.4.1",
};

const isStateful = (key: string): key is StatefulService =>
  key in STATEFUL_TAGS;

/** The pin of release <version> for a release.json images key. */
function pinOf(key: string, version: string, stateful: StatefulTags = {}) {
  const entry = Object.values(IMAGE_KEYS).find(([k]) => k === key);
  if (!entry) throw new Error(`unknown image key ${key}`);
  const tag = isStateful(key)
    ? (stateful[version]?.[key] ?? STATEFUL_TAGS[key])
    : version;
  return image(entry[1], tag);
}

function imageLines(version: string, stateful: StatefulTags = {}) {
  return [
    `MENARA_VERSION=${version}`,
    ...Object.entries(IMAGE_KEYS).map(
      ([envKey, [key]]) => `${envKey}=${pinOf(key, version, stateful)}`
    ),
  ];
}

const sha256 = (text: string) =>
  createHash("sha256").update(text).digest("hex");

/** The release's compose.yaml and update.sh (as published next to it). */
const composeOf = (version: string) => `# compose v${version}\nservices: {}\n`;
const updaterOf = (version: string) =>
  `#!/bin/sh\n# update.sh of v${version}\nexit 0\n`;

function releaseJson(
  version: string,
  minFrom: string,
  stateful: StatefulTags = {},
  minRestore?: string
) {
  const images = Object.fromEntries(
    Object.values(IMAGE_KEYS).map(([key]) => [
      key,
      pinOf(key, version, stateful),
    ])
  );
  return JSON.stringify({
    version,
    minFrom,
    ...(minRestore ? { minRestore } : {}),
    images,
    assets: {
      "compose.yaml": sha256(composeOf(version)),
      "update.sh": sha256(updaterOf(version)),
    },
    notesUrl: `https://github.com/romikusumabakti/menara/releases/tag/v${version}`,
  });
}

function envFile(version: string, stateful: StatefulTags = {}) {
  return [
    "# menara instance",
    "COMPOSE_PROJECT_NAME=menara",
    "MENARA_DIR=/opt/menara",
    ...imageLines(version, stateful),
    "MENARA_HTTP_PORT=8080",
    "BETTER_AUTH_URL=https://app.example.test",
    `SECRETS_KEY=${SECRET}`,
    "POSTGRES_PASSWORD=pg-pass-do-not-log",
    "",
  ].join("\n");
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

type Setup = {
  current?: string;
  releases?: Record<string, string>;
  minRestore?: Record<string, string>;
  stateful?: StatefulTags;
};

function setup({
  current = "1.2.0",
  releases = {},
  minRestore = {},
  stateful = {},
}: Setup = {}) {
  const root = mkdtempSync(join(tmpdir(), "update-sh-"));
  roots.push(root);
  const bin = join(root, "bin");
  const state = join(root, "state");
  const rel = join(root, "releases");
  const dir = join(root, "menara");
  const updates = join(dir, "updates");
  for (const d of [bin, state, rel, updates]) mkdirSync(d, { recursive: true });
  const hostBin = hostTools(join(root, "host-bin"));
  chmodSync(updates, 0o770);
  for (const [name, body] of [
    ["docker", STUB_DOCKER],
    ["curl", STUB_CURL],
    // Health retries need no real wait; the TERM stub's own `sleep 1` is real.
    ["sleep", '#!/bin/sh\n[ "$1" = 1 ] && exec /bin/sleep 1\nexit 0\n'],
    // The real uid: update.sh checks that its files are owned by it.
    ["id", `#!/bin/sh\n[ "$1" = -u ] && echo ${process.getuid?.() ?? 0}\n`],
  ] as const) {
    writeFileSync(join(bin, name), body, { mode: 0o755 });
  }
  const defaults: Record<string, string> = {
    "1.2.0": "1.0.0",
    "1.3.0": "1.0.0",
    "2.0.0": "1.3.0",
    "1.1.0": "1.0.0",
  };
  for (const [v, minFrom] of Object.entries({ ...defaults, ...releases })) {
    writeFileSync(
      join(rel, `${v}.json`),
      `${releaseJson(v, minFrom, stateful, minRestore[v])}\n`
    );
    mkdirSync(join(rel, v));
    writeFileSync(join(rel, v, "compose.yaml"), composeOf(v));
    writeFileSync(join(rel, v, "update.sh"), updaterOf(v));
  }
  const env = envFile(current, stateful);
  writeFileSync(join(dir, ".env"), env, { mode: 0o600 });
  writeFileSync(join(dir, "compose.yaml"), composeOf(current));
  writeFileSync(join(state, "deployed"), current);
  const log = join(state, "calls.log");
  writeFileSync(log, "");

  const writeRequest = (content: string) =>
    writeFileSync(join(updates, "request.json"), content);
  const request = (r: UpdateRequest) => writeRequest(serializeUpdateRequest(r));

  const run = (extraEnv: Record<string, string> = {}, wrap: string[] = []) => {
    const result = spawnSync(wrap[0] ?? "sh", [...wrap.slice(1), SCRIPT, dir], {
      encoding: "utf8",
      env: {
        PATH: `${bin}:${hostBin}`,
        HOME: root,
        STUB_LOG: log,
        STUB_STATE: state,
        STUB_RELEASES: rel,
        ...extraEnv,
      },
    });
    return result;
  };

  const calls = () => readFileSync(log, "utf8").split("\n").filter(Boolean);
  const dockerCalls = () => calls().filter((c) => c.startsWith("docker "));
  const statusPath = join(updates, "status.json");
  const status = () =>
    updateStatusSchema.parse(JSON.parse(readFileSync(statusPath, "utf8")));
  const readEnv = () => readFileSync(join(dir, ".env"), "utf8");
  const readCompose = () => readFileSync(join(dir, "compose.yaml"), "utf8");
  const updater = join(dir, ".updater");
  const logs = () => {
    const logsDir = join(updates, "logs");
    return existsSync(logsDir)
      ? readdirSync(logsDir).map((f) => readFileSync(join(logsDir, f), "utf8"))
      : [];
  };

  return {
    root,
    bin,
    dir,
    updates,
    updater,
    rel,
    state,
    env,
    run,
    request,
    writeRequest,
    calls,
    dockerCalls,
    status,
    statusPath,
    readEnv,
    readCompose,
    logs,
  };
}

const by = { requestedBy: "0195f0c2-7d1e-7abc-8def-0123456789ab" };
const at = { requestedAt: "2026-11-09T10:00:00.000Z" };
const restoreOf = (version: string): UpdateRequest => ({
  action: "restore",
  objectKey: `local:menara/2026-11-08T023000.000Z-a1b2c3-${version}/`,
  version,
  ...by,
  ...at,
});
const updateTo = (version: string): UpdateRequest => ({
  action: "update",
  version,
  ...by,
  ...at,
});

function expectNoSecrets(t: ReturnType<typeof setup>) {
  for (const text of [...t.logs(), readFileSync(t.statusPath, "utf8")]) {
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain("pg-pass-do-not-log");
  }
}

describe("update.sh", () => {
  it.each([
    ["shell metacharacters", '"1.2.3; rm -rf /"'],
    ["a path", '"../x"'],
  ])("rejects non-version request (%s)", (_name, version) => {
    const t = setup();
    t.writeRequest(
      `{"action":"update","version":${version},"requestedBy":"u1","requestedAt":"2026-11-09T10:00:00.000Z"}\n`
    );
    const result = t.run();
    expect(result.status).toBe(1);
    expect(t.status()).toMatchObject({
      action: null,
      version: null,
      from: "1.2.0",
      step: "validate",
      state: "refused",
      code: "invalidRequest",
    });
    expect(t.calls()).toEqual([]);
    expect(t.readEnv()).toBe(t.env);
  });

  it.each([
    [
      "extra key",
      '{"action":"update","version":"1.3.0","requestedBy":"u1","requestedAt":"2026-11-09T10:00:00.000Z","x":1}',
    ],
    [
      "two lines",
      '{"action":"update","version":"1.3.0",\n"requestedBy":"u1","requestedAt":"2026-11-09T10:00:00.000Z"}',
    ],
    [
      "restore key with ..",
      '{"action":"restore","objectKey":"local:a/../../etc/","version":"1.2.0","requestedBy":"u1","requestedAt":"2026-11-09T10:00:00.000Z"}',
    ],
    [
      "restore key over 511 characters",
      `{"action":"restore","objectKey":"local:${"a".repeat(512)}","version":"1.2.0","requestedBy":"u1","requestedAt":"2026-11-09T10:00:00.000Z"}`,
    ],
    [
      "restore key as an option",
      '{"action":"restore","objectKey":"--help","version":"1.2.0","requestedBy":"u1","requestedAt":"2026-11-09T10:00:00.000Z"}',
    ],
  ])("rejects a non-canonical request (%s)", (_name, content) => {
    const t = setup();
    t.writeRequest(content);
    expect(t.run().status).toBe(1);
    expect(t.status()).toMatchObject({
      state: "refused",
      code: "invalidRequest",
    });
    expect(t.calls()).toEqual([]);
  });

  it("does not follow a symlinked request", () => {
    const t = setup();
    const target = join(t.root, "elsewhere.json");
    writeFileSync(target, serializeUpdateRequest(updateTo("1.3.0")));
    symlinkSync(target, join(t.updates, "request.json"));
    expect(t.run().status).toBe(1);
    expect(t.status()).toMatchObject({
      state: "refused",
      code: "invalidRequest",
    });
    expect(t.calls()).toEqual([]);
  });

  it("rejects below minFrom", () => {
    const t = setup();
    t.request(updateTo("2.0.0"));
    expect(t.run().status).toBe(1);
    expect(t.status()).toMatchObject({
      action: "update",
      version: "2.0.0",
      from: "1.2.0",
      state: "refused",
      code: "belowMinFrom",
    });
    expect(t.dockerCalls()).toEqual([]);
    expect(t.readEnv()).toBe(t.env);
  });

  it("rejects downgrade", () => {
    const t = setup();
    t.request(updateTo("1.1.0"));
    expect(t.run().status).toBe(1);
    expect(t.status()).toMatchObject({ state: "refused", code: "downgrade" });
    expect(t.dockerCalls()).toEqual([]);
  });

  it("refuses a release.json with a non-digest image", () => {
    const t = setup();
    const bad = JSON.parse(releaseJson("1.3.0", "1.0.0"));
    bad.images.app = "ghcr.io/romikusumabakti/menara:latest";
    writeFileSync(join(t.root, "releases", "1.3.0.json"), JSON.stringify(bad));
    t.request(updateTo("1.3.0"));
    expect(t.run().status).toBe(1);
    expect(t.status()).toMatchObject({
      state: "refused",
      code: "invalidRelease",
    });
    expect(t.dockerCalls()).toEqual([]);
  });

  it("backup failure aborts update", () => {
    const t = setup();
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_FAIL: "backup" }).status).toBe(1);
    const status = t.status();
    expect(status).toMatchObject({
      step: "backup",
      state: "failed",
      code: "backupFailed",
    });
    expect(status.logTail.join("\n")).toContain("backupAlreadyRunning");
    expect(t.dockerCalls()).toEqual([
      "docker compose run --rm --no-deps app menara backup run --trigger update [1.2.0]",
    ]);
    expect(t.readEnv()).toBe(t.env);
  });

  it("rolls back when health fails", () => {
    const t = setup();
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_HEALTH_FAIL_VERSION: "1.3.0" }).status).toBe(1);
    expect(t.status()).toMatchObject({
      step: "rollback",
      state: "rolled_back",
      code: "healthFailed",
    });
    expect(t.readEnv()).toBe(t.env);
    const previous = readFileSync(join(t.updater, "previous.env"), "utf8");
    expect(previous).toBe(`${imageLines("1.2.0").join("\n")}\n`);
    const envLines = t.readEnv().split("\n");
    for (const line of previous.trim().split("\n")) {
      expect(envLines).toContain(line);
    }
    expect(t.dockerCalls()).toEqual([
      "docker compose run --rm --no-deps app menara backup run --trigger update [1.2.0]",
      "docker compose pull [1.3.0]",
      "docker compose run --rm migrate [1.3.0]",
      "docker compose up -d --wait --wait-timeout 180 [1.3.0]",
      "docker compose up -d --wait --wait-timeout 180 [1.2.0]",
    ]);
    expectNoSecrets(t);
  });

  it("rolls back when migrate fails", () => {
    const t = setup();
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_FAIL: "migrate" }).status).toBe(1);
    expect(t.status()).toMatchObject({
      state: "rolled_back",
      code: "migrateFailed",
    });
    expect(t.readEnv()).toBe(t.env);
    expect(t.dockerCalls().at(-1)).toBe(
      "docker compose up -d --wait --wait-timeout 180 [1.2.0]"
    );
  });

  it("succeeds", () => {
    const t = setup();
    t.request(updateTo("1.3.0"));
    const result = t.run();
    expect(result.status, result.stderr).toBe(0);
    expect(t.calls()).toEqual([
      "curl https://github.com/romikusumabakti/menara/releases/download/v1.3.0/release.json ",
      "curl https://github.com/romikusumabakti/menara/releases/download/v1.3.0/compose.yaml ",
      "curl https://github.com/romikusumabakti/menara/releases/download/v1.3.0/update.sh ",
      "docker compose run --rm --no-deps app menara backup run --trigger update [1.2.0]",
      "docker compose pull [1.3.0]",
      "docker compose run --rm migrate [1.3.0]",
      "docker compose up -d --wait --wait-timeout 180 [1.3.0]",
      "curl http://127.0.0.1:8080/api/health Host: app.example.test",
    ]);
    const status = t.status();
    expect(status).toMatchObject({
      action: "update",
      version: "1.3.0",
      from: "1.2.0",
      step: "done",
      state: "succeeded",
      code: null,
    });
    expect(status.finishedAt).not.toBeNull();
    // Only the pinned lines changed; secrets and everything else are kept.
    expect(t.readEnv()).toBe(
      t.env
        .split("\n")
        .map((line) => {
          const key = line.split("=")[0] ?? "";
          const next = imageLines("1.3.0").find((l) => l.startsWith(`${key}=`));
          return next ?? line;
        })
        .join("\n")
    );
    expect(statSync(join(t.dir, ".env")).mode & 0o777).toBe(0o600);
    expect(statSync(t.statusPath).mode & 0o777).toBe(0o640);
    // The request is consumed, so it cannot be replayed.
    expect(existsSync(join(t.updates, "request.json"))).toBe(false);
    expectNoSecrets(t);
  });

  it("status survives app restart", () => {
    // The app never writes status.json: the host run records each step while
    // `up` replaces the app container, and the final result is on disk for
    // the new app to read.
    const t = setup();
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_SNAPSHOT: "up" }).status).toBe(0);
    const during = updateStatusSchema.parse(
      JSON.parse(readFileSync(join(t.state, "snapshot.json"), "utf8"))
    );
    expect(during).toMatchObject({
      step: "up",
      state: "running",
      finishedAt: null,
    });
    const after = t.status();
    expect(after).toMatchObject({ runId: during.runId, state: "succeeded" });
    expect(after.logTail.length).toBeGreaterThan(0);
    const logsDir = join(t.updates, "logs");
    expect(readdirSync(logsDir)).toContain(`${after.runId}.log`);
    expect(statSync(logsDir).mode & 0o777).toBe(0o750);
    expect(statSync(t.updates).mode & 0o7777).toBe(0o1770);
  });

  it("restore pins manifest version, then updates to the newer one", () => {
    const t = setup({ current: "1.3.0" });
    t.request({
      action: "restore",
      objectKey: "menara-backups/menara/2026-11-08T023000.000Z-a1b2c3-1.2.0/",
      version: "1.2.0",
      ...by,
      ...at,
    });
    const result = t.run();
    expect(result.status, result.stderr).toBe(0);
    expect(t.dockerCalls()).toEqual([
      "docker compose run --rm --no-deps app menara backup run --trigger restore [1.3.0]",
      "docker compose pull [1.2.0]",
      "docker compose stop app terminal [1.2.0]",
      "docker compose run --rm --no-deps app menara restore menara-backups/menara/2026-11-08T023000.000Z-a1b2c3-1.2.0/ [1.2.0]",
      "docker compose up -d --wait --wait-timeout 180 [1.2.0]",
      "docker compose pull [1.3.0]",
      "docker compose run --rm migrate [1.3.0]",
      "docker compose up -d --wait --wait-timeout 180 [1.3.0]",
    ]);
    expect(
      t.calls().filter((c) => c.startsWith("curl http://127.0.0.1"))
    ).toHaveLength(2);
    expect(t.status()).toMatchObject({
      action: "restore",
      version: "1.2.0",
      // The update phase started from the restored version.
      from: "1.2.0",
      step: "done",
      state: "succeeded",
      // The local copy, so undoing never needs the destination settings.
      safetyBackup: {
        id: "0195f0c2-0000-7abc-8def-0123456789ab",
        location: "local",
        objectKey: "menara/2026-11-09T100000.000Z-abcdef-1.3.0/",
      },
    });
    expect(t.readEnv()).toBe(t.env);
  });

  it("restores a backup below minFrom when minRestore allows it", () => {
    const t = setup({
      current: "2.0.0",
      releases: { "2.0.0": "1.3.0" },
      minRestore: { "2.0.0": "1.0.0" },
    });
    t.request(restoreOf("1.2.0"));
    const result = t.run();
    expect(result.status, result.stderr).toBe(0);
    expect(t.status()).toMatchObject({
      state: "succeeded",
      restored: true,
      version: "1.2.0",
    });
    expect(t.readEnv()).toContain("MENARA_VERSION=2.0.0");
    expect(t.dockerCalls()).toContain(
      "docker compose run --rm --no-deps app menara restore local:menara/2026-11-08T023000.000Z-a1b2c3-1.2.0/ [1.2.0]"
    );
  });

  it("falls back to minFrom without minRestore", () => {
    const t = setup({ current: "2.0.0", releases: { "2.0.0": "1.3.0" } });
    t.request(restoreOf("1.2.0"));
    expect(t.run().status).toBe(1);
    expect(t.status()).toMatchObject({
      state: "refused",
      code: "belowMinFrom",
    });
    expect(t.dockerCalls()).toEqual([]);
  });

  it("refuses a release.json with an invalid minRestore", () => {
    const t = setup({
      current: "2.0.0",
      releases: { "2.0.0": "1.3.0" },
      minRestore: { "2.0.0": "x.y" },
    });
    t.request(restoreOf("1.2.0"));
    expect(t.run().status).toBe(1);
    expect(t.status()).toMatchObject({
      state: "refused",
      code: "invalidRelease",
    });
  });

  it("a failed update after a restore rolls back to the restored version", () => {
    const t = setup({ current: "1.3.0" });
    t.request(restoreOf("1.2.0"));
    expect(t.run({ STUB_HEALTH_FAIL_VERSION: "1.3.0" }).status).toBe(1);
    expect(t.status()).toMatchObject({
      state: "rolled_back",
      code: "healthFailed",
      from: "1.2.0",
    });
    expect(t.readEnv()).toBe(envFile("1.2.0"));
  });

  it("a failed safety backup aborts the restore", () => {
    const t = setup({ current: "1.3.0" });
    t.request(restoreOf("1.2.0"));
    expect(t.run({ STUB_FAIL: "backup" }).status).toBe(1);
    expect(t.status()).toMatchObject({ state: "failed", code: "backupFailed" });
    expect(t.dockerCalls()).toEqual([
      "docker compose run --rm --no-deps app menara backup run --trigger restore [1.3.0]",
    ]);
    expect(t.readEnv()).toBe(t.env);
  });

  it("restore stays on the manifest version when it is current", () => {
    const t = setup({ current: "1.2.0" });
    t.request({
      action: "restore",
      objectKey: "local:menara/2026-11-08T023000.000Z-a1b2c3-1.2.0/",
      version: "1.2.0",
      ...by,
      ...at,
    });
    expect(t.run().status).toBe(0);
    expect(t.dockerCalls().map((c) => c.split(" ")[2])).toEqual([
      "run",
      "pull",
      "stop",
      "run",
      "up",
    ]);
  });

  it("a failed restore stays on the restore version and offers the safety backup", () => {
    const t = setup({ current: "1.3.0" });
    t.request(restoreOf("1.2.0"));
    expect(t.run({ STUB_FAIL: "restore" }).status).toBe(1);
    const status = t.status();
    expect(status).toMatchObject({ state: "failed", code: "restoreFailed" });
    expect(status.safetyBackup).toMatchObject({
      location: "local",
      objectKey: "menara/2026-11-09T100000.000Z-abcdef-1.3.0/",
    });
    expect(t.readEnv()).toBe(envFile("1.2.0"));
    expect(t.dockerCalls().at(-1)).toBe(
      "docker compose up -d --wait --wait-timeout 180 [1.2.0]"
    );
  });

  it.each([
    ["restoreKeyMismatch", "restoreKeyMismatch"],
    ["somethingNew", "restoreRefused"],
  ])("a refused restore (exit 3, %s) rolls back", (cliCode, code) => {
    const t = setup({ current: "1.3.0" });
    t.request(restoreOf("1.2.0"));
    expect(t.run({ STUB_RESTORE_REFUSE: cliCode }).status).toBe(1);
    expect(t.status()).toMatchObject({ state: "rolled_back", code });
    expect(t.readEnv()).toBe(t.env);
    expect(t.dockerCalls().at(-1)).toBe(
      "docker compose up -d --wait --wait-timeout 180 [1.3.0]"
    );
  });

  it("a safety backup without a local copy aborts the restore", () => {
    const t = setup({ current: "1.3.0" });
    t.request(restoreOf("1.2.0"));
    expect(t.run({ STUB_BACKUP_NO_LOCAL: "1" }).status).toBe(1);
    expect(t.status()).toMatchObject({ state: "failed", code: "backupFailed" });
    expect(t.dockerCalls()).toEqual([
      "docker compose run --rm --no-deps app menara backup run --trigger restore [1.3.0]",
    ]);
    expect(t.readEnv()).toBe(t.env);
  });

  it("an unreadable safety backup result aborts the restore", () => {
    const t = setup({ current: "1.3.0" });
    t.request(restoreOf("1.2.0"));
    expect(t.run({ STUB_BACKUP_GARBLED: "1" }).status).toBe(1);
    expect(t.status()).toMatchObject({ state: "failed", code: "backupFailed" });
    expect(t.dockerCalls()).toEqual([
      "docker compose run --rm --no-deps app menara backup run --trigger restore [1.3.0]",
    ]);
    expect(existsSync(join(t.updater, "previous.env"))).toBe(false);
    expect(t.readEnv()).toBe(t.env);
  });

  it("TERM in the update after a restore rolls back to the restored version", () => {
    const t = setup({ current: "1.3.0" });
    t.request(restoreOf("1.2.0"));
    expect(t.run({ STUB_KILL: "pull@1.3.0" }).status).not.toBe(0);
    expect(t.status()).toMatchObject({
      state: "rolled_back",
      code: "interrupted",
      from: "1.2.0",
    });
    expect(t.readEnv()).toBe(envFile("1.2.0"));
    expect(t.dockerCalls().at(-1)).toBe(
      "docker compose up -d --wait --wait-timeout 180 [1.2.0]"
    );
  });

  it("a stop failure before the restore rolls back", () => {
    const t = setup({ current: "1.3.0" });
    t.request(restoreOf("1.2.0"));
    expect(t.run({ STUB_FAIL: "stop" }).status).toBe(1);
    expect(t.status()).toMatchObject({
      state: "rolled_back",
      code: "stopFailed",
    });
    expect(t.readEnv()).toBe(t.env);
  });

  it("TERM mid-migrate rolls back", () => {
    const t = setup();
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_KILL: "migrate" }).status).not.toBe(0);
    expect(t.status()).toMatchObject({
      step: "rollback",
      state: "rolled_back",
      code: "interrupted",
    });
    expect(t.readEnv()).toBe(t.env);
    expect(t.dockerCalls().slice(-2)).toEqual([
      "docker compose run --rm migrate [1.3.0]",
      "docker compose up -d --wait --wait-timeout 180 [1.2.0]",
    ]);
  });

  it("TERM between stop and the restore brings Menara back", () => {
    const t = setup({ current: "1.3.0" });
    t.request(restoreOf("1.2.0"));
    expect(t.run({ STUB_KILL: "stop" }).status).not.toBe(0);
    expect(t.status()).toMatchObject({
      state: "rolled_back",
      code: "interrupted",
    });
    expect(t.readEnv()).toBe(t.env);
    expect(t.dockerCalls().at(-1)).toBe(
      "docker compose up -d --wait --wait-timeout 180 [1.3.0]"
    );
  });

  it("TERM mid-restore starts the restore version again", () => {
    const t = setup({ current: "1.3.0" });
    t.request(restoreOf("1.2.0"));
    expect(t.run({ STUB_KILL: "restore" }).status).not.toBe(0);
    expect(t.status()).toMatchObject({
      state: "failed",
      code: "restoreFailed",
    });
    expect(t.readEnv()).toBe(envFile("1.2.0"));
    expect(t.dockerCalls().at(-1)).toBe(
      "docker compose up -d --wait --wait-timeout 180 [1.2.0]"
    );
  });

  it("processes a request written during a run", () => {
    const t = setup();
    const next = join(t.root, "next.json");
    writeFileSync(next, serializeUpdateRequest(updateTo("1.3.0")));
    t.request(updateTo("1.3.0"));
    const first = t.run({ STUB_NEW_REQUEST: next });
    expect(first.status, first.stderr).toBe(0);
    const runLogs = readdirSync(join(t.updates, "logs"))
      .filter((f) => f.endsWith(".log"))
      .sort();
    expect(runLogs).toHaveLength(2);
    const status = t.status();
    expect(runLogs).toContain(`${status.runId}.log`);
    expect(status.state).toBe("succeeded");
    expect(
      t.dockerCalls().filter((c) => c.includes("backup run"))
    ).toHaveLength(2);
    expect(existsSync(join(t.updates, "request.json"))).toBe(false);
  });

  it("log tail drops ANSI escapes and never splits UTF-8", () => {
    const t = setup();
    t.request(updateTo("1.3.0"));
    t.run({ STUB_NOISY: "pull", STUB_FAIL: "pull" });
    const raw = readFileSync(t.statusPath);
    // Throws on any invalid UTF-8 sequence.
    new TextDecoder("utf-8", { fatal: true }).decode(raw);
    const tail = t.status().logTail;
    expect(tail).toContain("red alert done");
    expect(tail.join("\n")).not.toMatch(/\[[0-9;]*m|title/);
    const long = tail.find((l) => l.startsWith("xé"));
    expect(long).toBeDefined();
    expect(Buffer.byteLength(long ?? "")).toBeLessThanOrEqual(300);
    expect(long).toMatch(/^xé+$/);
  });

  it("refuses newer backup", () => {
    const t = setup({ current: "1.2.0" });
    t.request({
      action: "restore",
      objectKey: "local:menara/x/",
      version: "1.4.0",
      ...by,
      ...at,
    });
    expect(t.run().status).toBe(1);
    expect(t.status()).toMatchObject({
      action: "restore",
      version: "1.4.0",
      state: "refused",
      code: "backupTooNew",
    });
    expect(t.dockerCalls()).toEqual([]);
    expect(t.readEnv()).toBe(t.env);
  });

  it("lock prevents a second run", () => {
    const t = setup();
    t.request(updateTo("1.3.0"));
    mkdirSync(t.updater, { mode: 0o700 });
    const lock = join(t.updater, ".lock");
    writeFileSync(lock, "");
    // flock(1) holds the lock while the script runs inside it.
    const result = t.run({}, ["flock", lock, "sh"]);
    expect(result.status, result.stderr).toBe(0);
    expect(existsSync(t.statusPath)).toBe(false);
    expect(existsSync(join(t.updates, "request.json"))).toBe(true);
    expect(t.calls()).toEqual([]);
  });

  it("does nothing without a request", () => {
    const t = setup();
    expect(t.run().status).toBe(0);
    expect(existsSync(t.statusPath)).toBe(false);
    expect(t.calls()).toEqual([]);
  });

  // The snippet the one-off postgres container runs to make a new major's
  // cluster (bash: it sources the image's docker-entrypoint.sh).
  const pgInit = () => {
    const match = /^PG_INIT='([^']*)'$/m.exec(readFileSync(SCRIPT, "utf8"));
    if (!match?.[1]) throw new Error("PG_INIT not found in update.sh");
    return match[1];
  };

  it("PG_INIT is valid bash", () => {
    const result = spawnSync("bash", ["-n", "-c", pgInit()], {
      encoding: "utf8",
    });
    expect(result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("PG_INIT is shellcheck clean", (ctx) => {
    if (!lintToolAvailable("shellcheck")) {
      console.warn("shellcheck not found; skipping the lint of PG_INIT");
      ctx.skip();
    }
    // SC1091: the sourced entrypoint is in the image; SC2154: the variables
    // it sets (DATABASE_ALREADY_EXISTS, PG_MAJOR, POSTGRES_PASSWORD).
    const result = spawnSync(
      "shellcheck",
      ["-s", "bash", "-e", "SC1091,SC2154", "-"],
      { encoding: "utf8", input: pgInit() }
    );
    expect(result.stdout + result.stderr).toBe("");
    expect(result.status).toBe(0);
  });

  it("shellcheck clean", (ctx) => {
    if (!lintToolAvailable("shellcheck")) {
      console.warn("shellcheck not found; skipping the lint of update.sh");
      ctx.skip();
    }
    const result = spawnSync("shellcheck", ["-s", "sh", SCRIPT], {
      encoding: "utf8",
    });
    expect(result.stdout + result.stderr).toBe("");
    expect(result.status).toBe(0);
  });
});

// awk on PATH that breaks only the program writing the new .env (like a full
// disk under the write): STUB_AWK=fail every time, fail-once the first time,
// truncate (output cut short, exit 0) the first time.
const REAL_AWK = spawnSync("sh", ["-c", "command -v awk"], {
  encoding: "utf8",
}).stdout.trim();
const STUB_AWK = `#!/bin/sh
case "$*" in
  *'line[$1] = $0'*)
    n=$(cat "$STUB_STATE/awk-calls" 2>/dev/null || echo 0); n=$((n + 1))
    echo "$n" > "$STUB_STATE/awk-calls"
    if [ "$STUB_AWK" = fail ] || { [ "$STUB_AWK" = fail-once ] && [ "$n" = 1 ]; }; then
      printf 'COMPOSE_PROJECT_NAME=menara\\n'
      echo "awk: write error: No space left on device" >&2
      exit 2
    fi
    if [ "$STUB_AWK" = truncate ] && [ "$n" = 1 ]; then
      ${REAL_AWK} "$@" | head -n 2
      exit 0
    fi ;;
esac
exec ${REAL_AWK} "$@"
`;

describe("update.sh writes .env, compose.yaml and its state safely", () => {
  function withAwk(t: ReturnType<typeof setup>) {
    writeFileSync(join(t.bin, "awk"), STUB_AWK, { mode: 0o755 });
  }
  const leftovers = (dir: string) =>
    readdirSync(dir).filter((f) => /^\.(env|compose)\./.test(f));

  it("a failing .env write leaves .env as it was (rollbackFailed when the rollback cannot write either)", () => {
    const t = setup();
    withAwk(t);
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_AWK: "fail" }).status).not.toBe(0);
    expect(t.readEnv()).toBe(t.env);
    expect(t.status()).toMatchObject({
      state: "failed",
      code: "rollbackFailed",
    });
    expect(t.status().logTail.join("\n")).toContain(".env is unchanged");
    expect(leftovers(t.dir)).toEqual([]);
    // No container ever ran under a half-written .env.
    expect(t.dockerCalls()).toEqual([
      "docker compose run --rm --no-deps app menara backup run --trigger update [1.2.0]",
    ]);
    expectNoSecrets(t);
  });

  it("a failing .env write rolls back and keeps the last good .env in .updater/.env.prev", () => {
    const t = setup();
    withAwk(t);
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_AWK: "fail-once" }).status).not.toBe(0);
    expect(t.readEnv()).toBe(t.env);
    expect(t.readCompose()).toBe(composeOf("1.2.0"));
    expect(t.status()).toMatchObject({
      state: "rolled_back",
      code: "updaterError",
    });
    const prev = join(t.updater, ".env.prev");
    expect(readFileSync(prev, "utf8")).toBe(t.env);
    expect(statSync(prev).mode & 0o777).toBe(0o600);
    expect(statSync(t.updater).mode & 0o777).toBe(0o700);
  });

  it("refuses a truncated .env (awk exit 0, lines missing)", () => {
    const t = setup();
    withAwk(t);
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_AWK: "truncate" }).status).not.toBe(0);
    expect(t.readEnv()).toBe(t.env);
    expect(t.readEnv()).toContain(`SECRETS_KEY=${SECRET}`);
    expect(t.status()).toMatchObject({ state: "rolled_back" });
    expect(t.status().logTail.join("\n")).toContain(
      ".env: the new file is incomplete"
    );
  });

  it("keeps duplicate pinned lines from counting as truncation", () => {
    const t = setup();
    writeFileSync(join(t.dir, ".env"), `${t.env}MENARA_VERSION=1.2.0\n`, {
      mode: 0o600,
    });
    t.request(updateTo("1.3.0"));
    const result = t.run();
    expect(result.status, result.stderr).toBe(0);
    expect(
      t
        .readEnv()
        .split("\n")
        .filter((l) => l.startsWith("MENARA_VERSION="))
    ).toEqual(["MENARA_VERSION=1.3.0"]);
  });

  it("installs the release's compose.yaml with the images and keeps the previous one", () => {
    const t = setup();
    t.request(updateTo("1.3.0"));
    expect(t.run().status).toBe(0);
    expect(t.readCompose()).toBe(composeOf("1.3.0"));
    expect(statSync(join(t.dir, "compose.yaml")).mode & 0o777).toBe(0o644);
    expect(readFileSync(join(t.updater, "compose.yaml.prev"), "utf8")).toBe(
      composeOf("1.2.0")
    );
    // Every step ran with the compose.yaml of its .env's release.
    expect(t.dockerCalls().join("\n")).not.toContain("compose=");
  });

  it("rolls compose.yaml back together with .env", () => {
    const t = setup();
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_HEALTH_FAIL_VERSION: "1.3.0" }).status).toBe(1);
    expect(t.status()).toMatchObject({ state: "rolled_back" });
    expect(t.readEnv()).toBe(t.env);
    expect(t.readCompose()).toBe(composeOf("1.2.0"));
    expect(t.dockerCalls().join("\n")).not.toContain("compose=");
  });

  it("a restore runs under the backup's compose.yaml, then the current one", () => {
    const t = setup({ current: "1.3.0" });
    t.request(restoreOf("1.2.0"));
    expect(t.run().status).toBe(0);
    expect(t.readCompose()).toBe(composeOf("1.3.0"));
    expect(t.dockerCalls()).toContain(
      "docker compose run --rm --no-deps app menara restore local:menara/2026-11-08T023000.000Z-a1b2c3-1.2.0/ [1.2.0]"
    );
    expect(t.dockerCalls().join("\n")).not.toContain("compose=");
  });

  it.each(["compose.yaml", "update.sh"])(
    "refuses a release whose %s does not match its sha256 (invalidRelease)",
    (asset) => {
      const t = setup();
      writeFileSync(join(t.rel, "1.3.0", asset), "# tampered\n");
      t.request(updateTo("1.3.0"));
      expect(t.run().status).toBe(1);
      expect(t.status()).toMatchObject({
        state: "refused",
        code: "invalidRelease",
      });
      expect(t.dockerCalls()).toEqual([]);
      expect(t.readEnv()).toBe(t.env);
      expect(t.readCompose()).toBe(composeOf("1.2.0"));
    }
  );

  it("refuses a release.json without the asset checksums", () => {
    const t = setup();
    const bad = JSON.parse(releaseJson("1.3.0", "1.0.0"));
    delete bad.assets;
    writeFileSync(join(t.rel, "1.3.0.json"), JSON.stringify(bad));
    t.request(updateTo("1.3.0"));
    expect(t.run().status).toBe(1);
    expect(t.status()).toMatchObject({ code: "invalidRelease" });
    expect(t.dockerCalls()).toEqual([]);
  });

  it("installs the release's update.sh for the next run only after a success", () => {
    const failed = setup();
    failed.request(updateTo("1.3.0"));
    expect(failed.run({ STUB_HEALTH_FAIL_VERSION: "1.3.0" }).status).toBe(1);
    expect(existsSync(join(failed.updater, "update.sh"))).toBe(false);

    const ok = setup();
    ok.request(updateTo("1.3.0"));
    expect(ok.run().status).toBe(0);
    const installed = join(ok.updater, "update.sh");
    expect(readFileSync(installed, "utf8")).toBe(updaterOf("1.3.0"));
    expect(statSync(installed).mode & 0o777).toBe(0o700);
  });

  it("after a restore that continues to the current version, installs that version's update.sh", () => {
    const t = setup({ current: "1.3.0" });
    t.request(restoreOf("1.2.0"));
    expect(t.run().status).toBe(0);
    expect(readFileSync(join(t.updater, "update.sh"), "utf8")).toBe(
      updaterOf("1.3.0")
    );
  });

  it("marks a restore that succeeded before its follow-up update rolled back", () => {
    const t = setup({ current: "1.3.0" });
    t.request(restoreOf("1.2.0"));
    expect(t.run({ STUB_HEALTH_FAIL_VERSION: "1.3.0" }).status).toBe(1);
    expect(t.status()).toMatchObject({
      action: "restore",
      state: "rolled_back",
      restored: true,
    });

    const refused = setup({ current: "1.3.0" });
    refused.request(restoreOf("1.2.0"));
    refused.run({ STUB_RESTORE_REFUSE: "restoreKeyMismatch" });
    expect(refused.status().state).toBe("rolled_back");
    expect(refused.status().restored).toBeUndefined();
  });

  it("replaces a directory the app planted as status.json", () => {
    const t = setup();
    mkdirSync(join(t.updates, "status.json", "inner"), { recursive: true });
    t.request(updateTo("1.3.0"));
    expect(t.run().status).toBe(0);
    expect(statSync(t.statusPath).isFile()).toBe(true);
    expect(t.status()).toMatchObject({ state: "succeeded" });
  });

  it("keeps its private state out of updates/", () => {
    const t = setup();
    // The app can create entries in updates/; nothing there is read as state.
    mkdirSync(join(t.updates, "previous.env"));
    mkdirSync(join(t.updates, ".lock"));
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_HEALTH_FAIL_VERSION: "1.3.0" }).status).toBe(1);
    expect(t.status()).toMatchObject({ state: "rolled_back" });
    expect(t.readEnv()).toBe(t.env);
    expect(readdirSync(t.updater).sort()).toEqual(
      [
        ".env.prev",
        ".lock",
        "compose.yaml.prev",
        "previous.env",
        "stateful.env",
      ].sort()
    );
  });

  it("refuses (and consumes) a request when .env is missing", () => {
    const t = setup();
    rmSync(join(t.dir, ".env"));
    t.request(updateTo("1.3.0"));
    expect(t.run().status).toBe(1);
    expect(t.status()).toMatchObject({
      state: "refused",
      code: "invalidInstall",
    });
    expect(existsSync(join(t.updates, "request.json"))).toBe(false);
    expect(t.calls()).toEqual([]);
  });
});

describe("update.sh and stateful images", () => {
  const STATEFUL_KEYS = ["POSTGRES_IMAGE", "VALKEY_IMAGE", "GARAGE_IMAGE"];
  const statefulLines = (version: string, stateful: StatefulTags = {}) =>
    imageLines(version, stateful).filter((l) =>
      STATEFUL_KEYS.includes(l.split("=")[0] ?? "")
    );
  const highWater = (t: ReturnType<typeof setup>) =>
    readFileSync(join(t.updater, "stateful.env"), "utf8");
  const pinLine = (
    envKey: string,
    key: string,
    version: string,
    stateful: StatefulTags = {}
  ) => `${envKey}=${pinOf(key, version, stateful)}`;
  const newer: StatefulTags = {
    "1.3.0": { valkey: "9.2.2-alpine", garage: "v2.6.0" },
  };

  it("seeds stateful.env from .env on the first run", () => {
    const t = setup();
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_FAIL: "backup" }).status).toBe(1);
    expect(highWater(t)).toBe(`${statefulLines("1.2.0").join("\n")}\n`);
    expect(statSync(join(t.updater, "stateful.env")).mode & 0o777).toBe(0o600);
  });

  it("rollback keeps a started newer valkey and garage", () => {
    const t = setup({ stateful: newer });
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_FAIL: "migrate" }).status).toBe(1);
    expect(t.status()).toMatchObject({
      state: "rolled_back",
      code: "migrateFailed",
    });
    const env = t.readEnv().split("\n");
    expect(env).toContain("MENARA_VERSION=1.2.0");
    expect(env).toContain(pinLine("MENARA_IMAGE", "app", "1.2.0"));
    expect(env).toContain(pinLine("POSTGRES_IMAGE", "postgres", "1.2.0"));
    expect(env).toContain(pinLine("VALKEY_IMAGE", "valkey", "1.3.0", newer));
    expect(env).toContain(pinLine("GARAGE_IMAGE", "garage", "1.3.0", newer));
    expect(highWater(t)).toBe(`${statefulLines("1.3.0", newer).join("\n")}\n`);
    expect(t.logs().join("\n")).toContain(
      "valkey: keeping 9.2.2-alpine; the target pins 8.1.4-alpine"
    );
    expectNoSecrets(t);
  });

  it("a pull failure rolls back valkey too", () => {
    const t = setup({ stateful: newer });
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_FAIL: "pull" }).status).toBe(1);
    expect(t.status()).toMatchObject({
      state: "rolled_back",
      code: "pullFailed",
    });
    // Never started, so never the high-water.
    expect(t.readEnv()).toBe(t.env);
    expect(highWater(t)).toBe(`${statefulLines("1.2.0").join("\n")}\n`);
  });

  it("raises postgres at the pull only within its major", () => {
    const patch: StatefulTags = { "1.3.0": { postgres: "18.1" } };
    const same = setup({ stateful: patch });
    same.request(updateTo("1.3.0"));
    expect(same.run({ STUB_FAIL: "migrate" }).status).toBe(1);
    expect(same.status()).toMatchObject({ state: "rolled_back" });
    expect(same.readEnv().split("\n")).toContain(
      pinLine("POSTGRES_IMAGE", "postgres", "1.3.0", patch)
    );

    const major: StatefulTags = { "1.3.0": { postgres: "19" } };
    const other = setup({ stateful: major });
    other.request(updateTo("1.3.0"));
    expect(other.run({ STUB_FAIL: "migrate" }).status).toBe(1);
    expect(other.status()).toMatchObject({ state: "rolled_back" });
    expect(other.readEnv()).toBe(other.env);
    expect(highWater(other)).toBe(`${statefulLines("1.2.0").join("\n")}\n`);
  });

  it("restore keeps newer stateful images", () => {
    const valkey: StatefulTags = { "1.3.0": { valkey: "9.2.2-alpine" } };
    const t = setup({ current: "1.3.0", stateful: valkey });
    t.request(restoreOf("1.2.0"));
    const result = t.run({ STUB_SNAPSHOT: "restore" });
    expect(result.status, result.stderr).toBe(0);
    const kept = pinLine("VALKEY_IMAGE", "valkey", "1.3.0", valkey);
    const during = readFileSync(join(t.state, "snapshot.env"), "utf8");
    expect(during.split("\n")).toContain("MENARA_VERSION=1.2.0");
    expect(during.split("\n")).toContain(kept);
    expect(t.readEnv()).toBe(t.env);
    expect(t.logs().join("\n")).toContain(
      "valkey: keeping 9.2.2-alpine; the target pins 8.1.4-alpine"
    );
  });

  it("refuses a release whose stateful pin has no numeric tag", () => {
    const t = setup({ stateful: { "1.3.0": { valkey: "latest" } } });
    t.request(updateTo("1.3.0"));
    expect(t.run().status).toBe(1);
    expect(t.status()).toMatchObject({
      state: "refused",
      code: "invalidRelease",
    });
    expect(t.dockerCalls()).toEqual([]);
    expect(t.readEnv()).toBe(t.env);
  });

  it.each([
    ["a symlink", "symlink"],
    ["2 lines", "short"],
    ["a non-digest pin", "digestless"],
    ["a tag without a version", "versionless"],
  ])(
    "refuses a stateful.env that is not a valid owned file (%s)",
    (_name, kind) => {
      const t = setup();
      mkdirSync(t.updater, { mode: 0o700 });
      const file = join(t.updater, "stateful.env");
      const lines = statefulLines("1.2.0");
      let content = `${lines.join("\n")}\n`;
      if (kind === "short") content = `${lines.slice(0, 2).join("\n")}\n`;
      if (kind === "digestless")
        content = content.replace(
          /^VALKEY_IMAGE=.*$/m,
          "VALKEY_IMAGE=docker.io/valkey/valkey:9.2.2-alpine"
        );
      if (kind === "versionless")
        content = content.replace(
          /^VALKEY_IMAGE=.*$/m,
          `VALKEY_IMAGE=${image("docker.io/valkey/valkey", "latest")}`
        );
      const target = kind === "symlink" ? join(t.root, "elsewhere.env") : file;
      writeFileSync(target, content, { mode: 0o600 });
      if (kind === "symlink") symlinkSync(target, file);
      t.request(updateTo("1.3.0"));
      expect(t.run().status).toBe(1);
      expect(t.status()).toMatchObject({
        state: "refused",
        code: "invalidInstall",
      });
      expect(readFileSync(target, "utf8")).toBe(content);
      expect(lstatSync(file).isSymbolicLink()).toBe(kind === "symlink");
      expect(t.dockerCalls()).toEqual([]);
      expect(t.readEnv()).toBe(t.env);
    }
  );

  it("TERM mid-migrate rolls back with newer stateful pins kept", () => {
    const t = setup({ stateful: newer });
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_KILL: "migrate" }).status).not.toBe(0);
    expect(t.status()).toMatchObject({
      step: "rollback",
      state: "rolled_back",
      code: "interrupted",
    });
    const env = t.readEnv().split("\n");
    expect(env).toContain("MENARA_VERSION=1.2.0");
    expect(env).toContain(pinLine("POSTGRES_IMAGE", "postgres", "1.2.0"));
    expect(env).toContain(pinLine("VALKEY_IMAGE", "valkey", "1.3.0", newer));
    expect(env).toContain(pinLine("GARAGE_IMAGE", "garage", "1.3.0", newer));
    expect(highWater(t)).toBe(`${statefulLines("1.3.0", newer).join("\n")}\n`);
  });

  it("never pins a stateful image when its tags cannot be compared", () => {
    // awk that prints nothing for tag_cmp with the target's valkey (a failed
    // compare must not count as "not older").
    const t = setup({ stateful: newer });
    writeFileSync(
      join(t.bin, "awk"),
      `#!/bin/sh\ncase "$*" in *'split(a, p, ".")'*'a=9.2.2'*|*'a=9.2.2'*'split(a, p, ".")'*) exit 0 ;; esac\nexec ${REAL_AWK} "$@"\n`,
      { mode: 0o755 }
    );
    t.request(updateTo("1.3.0"));
    expect(t.run().status).toBe(1);
    expect(t.status()).toMatchObject({
      state: "rolled_back",
      code: "updaterError",
    });
    expect(t.readEnv()).toBe(t.env);
    expect(t.dockerCalls().map((c) => c.split(" ")[2])).not.toContain("pull");
    expect(highWater(t)).toBe(`${statefulLines("1.2.0").join("\n")}\n`);
  });

  it("tag_cmp orders versions numerically", () => {
    // 9.10.0 is newer than 9.9.0 (a string order would say otherwise).
    const target: StatefulTags = { "1.3.0": { valkey: "9.9.0-alpine" } };
    const t = setup({ stateful: target });
    mkdirSync(t.updater, { mode: 0o700 });
    const high = `VALKEY_IMAGE=${image("docker.io/valkey/valkey", "9.10.0-alpine")}`;
    const lines = statefulLines("1.2.0").map((l) =>
      l.startsWith("VALKEY_IMAGE=") ? high : l
    );
    writeFileSync(join(t.updater, "stateful.env"), `${lines.join("\n")}\n`, {
      mode: 0o600,
    });
    t.request(updateTo("1.3.0"));
    const result = t.run();
    expect(result.status, result.stderr).toBe(0);
    expect(t.readEnv().split("\n")).toContain(high);
    expect(highWater(t)).toBe(`${lines.join("\n")}\n`);
    expect(t.logs().join("\n")).toContain(
      "valkey: keeping 9.10.0-alpine; the target pins 9.9.0-alpine"
    );
  });
});

describe("update.sh and a Postgres major upgrade", () => {
  // 1.3.0 moves postgres from 18 to 19.
  const major: StatefulTags = { "1.3.0": { postgres: "19" } };
  const pgLine = (version: string, stateful: StatefulTags = {}) =>
    `POSTGRES_IMAGE=${pinOf("postgres", version, stateful)}`;
  const highWater = (t: ReturnType<typeof setup>) =>
    readFileSync(join(t.updater, "stateful.env"), "utf8");
  const marker = (t: ReturnType<typeof setup>) =>
    join(t.updater, "postgres-upgrade.pending");
  const BACKUP =
    "docker compose run --rm --no-deps app menara backup run --trigger update --keep-local [1.2.0]";
  const step = (c: string) =>
    c.startsWith(
      "docker compose run --rm --no-deps --entrypoint sh postgres -c "
    )
      ? "disk"
      : c.startsWith(PG_INIT_CALL)
        ? `pginit ${c.slice(c.lastIndexOf("["))}`
        : c;

  it("upgrades postgres across a major", () => {
    const t = setup({ stateful: major });
    t.request(updateTo("1.3.0"));
    const result = t.run({ STUB_SNAPSHOT: "pgup" });
    expect(result.status, result.stderr).toBe(0);
    expect(t.dockerCalls().map(step)).toEqual([
      "docker compose stop app terminal [1.2.0]",
      "disk",
      BACKUP,
      // Removed once the marker is written: `restart: always` would start a
      // stopped app again at boot, on the half-loaded new cluster.
      "docker compose rm --stop --force app terminal [1.2.0]",
      "docker compose pull [1.3.0]",
      // The new major's cluster is made before its first start: the image's
      // entrypoint refuses to while the old major's cluster is on the volume.
      "pginit [1.3.0]",
      "docker compose up -d --wait --wait-timeout 180 postgres [1.3.0]",
      "docker compose run --rm --no-deps app menara restore --database-only local:menara/2026-11-09T100000.000Z-abcdef-1.2.0/ [1.3.0]",
      "docker compose run --rm migrate [1.3.0]",
      "docker compose up -d --wait --wait-timeout 180 [1.3.0]",
    ]);
    // Written before the new Postgres first starts.
    expect(readFileSync(join(t.state, "snapshot.marker"), "utf8")).toBe(
      "from=1.2.0\n"
    );
    const during = updateStatusSchema.parse(
      JSON.parse(readFileSync(join(t.state, "snapshot.json"), "utf8"))
    );
    expect(during).toMatchObject({
      step: "postgresUpgrade",
      state: "running",
      postgresUpgrade: true,
    });
    expect(t.status()).toMatchObject({
      state: "succeeded",
      code: null,
      postgresUpgrade: true,
    });
    // The upgrade backup is not a restore's safety backup.
    expect(t.status().safetyBackup).toBeUndefined();
    expect(t.readEnv().split("\n")).toContain(pgLine("1.3.0", major));
    expect(highWater(t).split("\n")).toContain(pgLine("1.3.0", major));
    expect(existsSync(marker(t))).toBe(false);
    expect(t.logs().join("\n")).toContain(
      "postgres: the old cluster /var/lib/postgresql/18/docker is kept; remove it by hand once you no longer need it"
    );
    expectNoSecrets(t);
    // The one-off container reads the password from the service's env, never
    // from its arguments, and the snippet is logged as one line.
    expect(t.calls().join("\n")).not.toContain("pg-pass-do-not-log");
    const logged = t
      .logs()
      .join("\n")
      .split("\n")
      .filter((l) => l.includes(`+ ${PG_INIT_CALL}`));
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("docker_init_database_dir");
  });

  it.each([
    ["the load fails", { STUB_FAIL: "pgload" }, "postgresUpgradeFailed"],
    [
      "the new postgres does not start",
      { STUB_FAIL: "pgup" },
      "postgresUpgradeFailed",
    ],
    [
      "the new cluster cannot be initialized",
      { STUB_FAIL: "pginit" },
      "postgresUpgradeFailed",
    ],
    [
      "TERM interrupts the cluster init",
      { STUB_KILL: "pginit" },
      "interrupted",
    ],
    ["migrate fails", { STUB_FAIL: "migrate" }, "migrateFailed"],
    ["health fails", { STUB_HEALTH_FAIL_VERSION: "1.3.0" }, "healthFailed"],
    ["TERM interrupts the load", { STUB_KILL: "pgload" }, "interrupted"],
  ])("rolls back to the old postgres when %s", (_name, env, code) => {
    const t = setup({ stateful: major });
    t.request(updateTo("1.3.0"));
    expect(t.run(env).status).not.toBe(0);
    expect(t.status()).toMatchObject({
      step: "rollback",
      state: "rolled_back",
      code,
    });
    expect(t.readEnv()).toBe(t.env);
    expect(t.readEnv().split("\n")).toContain(pgLine("1.2.0"));
    expect(highWater(t).split("\n")).toContain(pgLine("1.2.0"));
    expect(existsSync(marker(t))).toBe(false);
    expect(t.dockerCalls().at(-1)).toBe(
      "docker compose up -d --wait --wait-timeout 180 [1.2.0]"
    );
  });

  it("makes the new cluster with the marker written and the new pins", () => {
    const t = setup({ stateful: major });
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_SNAPSHOT: "pginit" }).status).toBe(0);
    expect(readFileSync(join(t.state, "snapshot.marker"), "utf8")).toBe(
      "from=1.2.0\n"
    );
    expect(
      readFileSync(join(t.state, "snapshot.env"), "utf8").split("\n")
    ).toContain(pgLine("1.3.0", major));
    const during = updateStatusSchema.parse(
      JSON.parse(readFileSync(join(t.state, "snapshot.json"), "utf8"))
    );
    expect(during).toMatchObject({ step: "postgresUpgrade", state: "running" });
  });

  it("keeps the marker when the cluster init and the rollback both fail", () => {
    const t = setup({ stateful: major });
    t.request(updateTo("1.3.0"));
    expect(
      t.run({ STUB_FAIL: "pginit", STUB_HEALTH_FAIL_VERSION: "1.2.0" }).status
    ).toBe(1);
    expect(t.status()).toMatchObject({
      state: "failed",
      code: "rollbackFailed",
    });
    expect(readFileSync(marker(t), "utf8")).toBe("from=1.2.0\n");
  });

  it("keeps the marker when the rollback fails too", () => {
    const t = setup({ stateful: major });
    t.request(updateTo("1.3.0"));
    expect(
      t.run({ STUB_FAIL: "pgload", STUB_HEALTH_FAIL_VERSION: "1.2.0" }).status
    ).toBe(1);
    expect(t.status()).toMatchObject({
      state: "failed",
      code: "rollbackFailed",
    });
    expect(readFileSync(marker(t), "utf8")).toBe("from=1.2.0\n");
  });

  it.each([
    ["without disk room", "1000000 1000"],
    ["when the disk probe is unreadable", "garbage"],
    ["when the probe numbers overflow", "1 1000000000000000000000"],
  ])("refuses the upgrade %s", (_name, disk) => {
    const t = setup({ stateful: major });
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_DISK: disk }).status).toBe(1);
    expect(t.status()).toMatchObject({
      state: "refused",
      code: "insufficientDisk",
    });
    const calls = t.dockerCalls().map(step);
    expect(calls).toEqual([
      "docker compose stop app terminal [1.2.0]",
      "disk",
      // Menara back up before the run ends.
      "docker compose up -d --wait --wait-timeout 180 [1.2.0]",
    ]);
    expect(t.readEnv()).toBe(t.env);
    expect(existsSync(marker(t))).toBe(false);
    expect(existsSync(join(t.updater, "previous.env"))).toBe(false);
  });

  it("requires room for 1.5 times the cluster plus 1 GiB", () => {
    const fits = setup({ stateful: major });
    fits.request(updateTo("1.3.0"));
    expect(fits.run({ STUB_DISK: "2000000 4048576" }).status).toBe(0);
    const short = setup({ stateful: major });
    short.request(updateTo("1.3.0"));
    expect(short.run({ STUB_DISK: "2000000 4048575" }).status).toBe(1);
    expect(short.status()).toMatchObject({ code: "insufficientDisk" });
  });

  it.each([
    ["has no local copy", { STUB_BACKUP_NO_LOCAL: "1" }],
    ["fails", { STUB_FAIL: "backup" }],
  ])("aborts the upgrade when the backup %s", (_name, env) => {
    const t = setup({ stateful: major });
    t.request(updateTo("1.3.0"));
    expect(t.run(env).status).toBe(1);
    expect(t.status()).toMatchObject({ state: "failed", code: "backupFailed" });
    expect(t.dockerCalls().map(step)).toEqual([
      "docker compose stop app terminal [1.2.0]",
      "disk",
      BACKUP,
      "docker compose up -d --wait --wait-timeout 180 [1.2.0]",
    ]);
    expect(t.readEnv()).toBe(t.env);
    expect(existsSync(marker(t))).toBe(false);
    expect(existsSync(join(t.updater, "previous.env"))).toBe(false);
  });

  it("a stop failure brings Menara back without pinning", () => {
    const t = setup({ stateful: major });
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_FAIL: "stop" }).status).toBe(1);
    expect(t.status()).toMatchObject({ state: "failed", code: "stopFailed" });
    expect(t.dockerCalls()).toEqual([
      "docker compose stop app terminal [1.2.0]",
      "docker compose up -d --wait --wait-timeout 180 [1.2.0]",
    ]);
    expect(t.readEnv()).toBe(t.env);
  });

  it("removes app and terminal only once the marker is written", () => {
    const t = setup({ stateful: major });
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_SNAPSHOT: "rm" }).status).toBe(0);
    expect(readFileSync(join(t.state, "snapshot.marker"), "utf8")).toBe(
      "from=1.2.0\n"
    );
    // Still on the old pins: nothing new has started yet.
    expect(
      readFileSync(join(t.state, "snapshot.env"), "utf8").split("\n")
    ).toContain(pgLine("1.2.0"));
  });

  it("a removal failure rolls back to the old postgres", () => {
    const t = setup({ stateful: major });
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_FAIL: "rm" }).status).toBe(1);
    expect(t.status()).toMatchObject({
      step: "rollback",
      state: "rolled_back",
      code: "stopFailed",
    });
    expect(t.dockerCalls().map(step).slice(-2)).toEqual([
      "docker compose rm --stop --force app terminal [1.2.0]",
      // Recreates the removed containers.
      "docker compose up -d --wait --wait-timeout 180 [1.2.0]",
    ]);
    expect(t.readEnv()).toBe(t.env);
    expect(existsSync(marker(t))).toBe(false);
  });

  it("a run killed before the marker only stopped app and terminal", () => {
    const t = setup({ stateful: major });
    t.request(updateTo("1.3.0"));
    t.run({ STUB_SIGKILL: "backup", TMPDIR: t.root });
    spawnSync("flock", [join(t.updater, ".lock"), "true"]);
    // Stopped, not removed: `restart: always` starts them again at boot, on
    // the old cluster, since the boot run has nothing to recover.
    expect(t.dockerCalls().some((c) => c.includes("compose rm"))).toBe(false);
    expect(existsSync(marker(t))).toBe(false);
    const before = t.calls().length;
    expect(t.run().status).toBe(0);
    expect(t.calls().slice(before)).toEqual([]);
    expect(t.status()).toMatchObject({ state: "failed", code: "interrupted" });
  });

  it("TERM during the upgrade backup brings Menara back", () => {
    const t = setup({ stateful: major });
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_KILL: "backup" }).status).not.toBe(0);
    expect(t.status()).toMatchObject({ state: "failed", code: "interrupted" });
    expect(t.dockerCalls().at(-1)).toBe(
      "docker compose up -d --wait --wait-timeout 180 [1.2.0]"
    );
    expect(t.readEnv()).toBe(t.env);
  });

  it("a same-major postgres patch takes the normal path", () => {
    const patch: StatefulTags = { "1.3.0": { postgres: "18.1" } };
    const t = setup({ stateful: patch });
    t.request(updateTo("1.3.0"));
    const result = t.run();
    expect(result.status, result.stderr).toBe(0);
    expect(t.dockerCalls()).toEqual([
      "docker compose run --rm --no-deps app menara backup run --trigger update [1.2.0]",
      "docker compose pull [1.3.0]",
      "docker compose run --rm migrate [1.3.0]",
      "docker compose up -d --wait --wait-timeout 180 [1.3.0]",
    ]);
    expect(highWater(t).split("\n")).toContain(pgLine("1.3.0", patch));
    expect(t.status().postgresUpgrade).toBeUndefined();
  });

  /** A run killed (SIGKILL, power loss) while the new cluster loads. */
  const killMidLoad = (t: ReturnType<typeof setup>) => {
    t.request(updateTo("1.3.0"));
    t.run({ STUB_SIGKILL: "pgload", TMPDIR: t.root });
    // The lock is free once nothing of the killed run holds it.
    spawnSync("flock", [join(t.updater, ".lock"), "true"]);
    expect(t.status().state).toBe("running");
    expect(readFileSync(marker(t), "utf8")).toBe("from=1.2.0\n");
    expect(t.readEnv().split("\n")).toContain(pgLine("1.3.0", major));
    return t.calls().length;
  };
  const RECOVERY = [
    "docker compose up -d --wait --wait-timeout 180 [1.2.0]",
    "curl http://127.0.0.1:8080/api/health Host: app.example.test",
  ];

  it("boot run rolls back an interrupted postgres upgrade", () => {
    const t = setup({ stateful: major });
    const before = killMidLoad(t);
    const result = t.run();
    expect(result.status, result.stderr).toBe(1);
    expect(t.status()).toMatchObject({
      // The interrupted update, from the version it rolled back to.
      action: "update",
      version: "1.3.0",
      from: "1.2.0",
      step: "rollback",
      state: "rolled_back",
      code: "interrupted",
    });
    expect(t.readEnv()).toBe(t.env);
    expect(t.readEnv().split("\n")).toContain(pgLine("1.2.0"));
    expect(highWater(t).split("\n")).toContain(pgLine("1.2.0"));
    expect(existsSync(marker(t))).toBe(false);
    // Health checked against the old version.
    expect(t.calls().slice(before)).toEqual(RECOVERY);
    expect(t.logs().join("\n")).toContain(
      "postgres: an upgrade from 1.2.0 did not finish; returning to the previous images"
    );
    expectNoSecrets(t);
  });

  it("boot run then processes a waiting request", () => {
    const t = setup({ stateful: major });
    const before = killMidLoad(t);
    t.request(updateTo("1.3.0"));
    const result = t.run();
    expect(result.status, result.stderr).toBe(0);
    expect(t.status()).toMatchObject({
      action: "update",
      version: "1.3.0",
      from: "1.2.0",
      state: "succeeded",
    });
    const calls = t.calls().slice(before);
    expect(calls.slice(0, 2)).toEqual(RECOVERY);
    expect(calls).toContain(
      "docker compose run --rm --no-deps app menara restore --database-only local:menara/2026-11-09T100000.000Z-abcdef-1.2.0/ [1.3.0]"
    );
    expect(highWater(t).split("\n")).toContain(pgLine("1.3.0", major));
    expect(existsSync(marker(t))).toBe(false);
    expect(existsSync(join(t.updates, "request.json"))).toBe(false);
  });

  it("a boot run whose rollback fails keeps the marker and the request", () => {
    const t = setup({ stateful: major });
    const before = killMidLoad(t);
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_HEALTH_FAIL_VERSION: "1.2.0" }).status).toBe(1);
    expect(t.status()).toMatchObject({
      step: "rollback",
      state: "failed",
      code: "rollbackFailed",
    });
    expect(readFileSync(marker(t), "utf8")).toBe("from=1.2.0\n");
    // Not consumed, and no second attempt in a loop.
    expect(existsSync(join(t.updates, "request.json"))).toBe(true);
    expect(t.dockerCalls().slice(-1)).toEqual([RECOVERY[0]]);
    expect(
      t
        .calls()
        .slice(before)
        .filter((c) => c.startsWith("docker "))
    ).toEqual([RECOVERY[0]]);
  });

  it("a boot run rolls back on an invalid marker when the previous images are valid", () => {
    const t = setup({ stateful: major });
    const before = killMidLoad(t);
    writeFileSync(marker(t), "from=1.2.0; rm -rf /\n");
    expect(t.run().status).toBe(1);
    expect(t.status()).toMatchObject({
      state: "rolled_back",
      code: "interrupted",
    });
    expect(t.readEnv()).toBe(t.env);
    expect(existsSync(marker(t))).toBe(false);
    expect(t.calls().slice(before)).toEqual(RECOVERY);
    const log = t.logs().join("\n");
    expect(log).toContain("postgres: the upgrade marker is not valid");
    // The marker's value is never logged (the upgrade's own log has PG_INIT,
    // whose `rm -rf "$PGDATA"` is not it).
    expect(log).not.toContain("rm -rf /");
  });

  it.each([
    ["previous.env is missing", "previous.env"],
    ["compose.yaml.prev is missing", "compose.yaml.prev"],
  ])("a boot run without a way back needs an operator (%s)", (_name, file) => {
    const t = setup({ stateful: major });
    const before = killMidLoad(t);
    rmSync(join(t.updater, file));
    const env = t.readEnv();
    expect(t.run().status).toBe(1);
    expect(t.status()).toMatchObject({
      state: "failed",
      code: "rollbackFailed",
    });
    expect(t.readEnv()).toBe(env);
    expect(readFileSync(marker(t), "utf8")).toBe("from=1.2.0\n");
    expect(t.calls().slice(before)).toEqual([]);
  });

  it("a boot run whose marker cannot be removed ends rollbackFailed", () => {
    const t = setup({ stateful: major });
    killMidLoad(t);
    rmSync(marker(t));
    mkdirSync(join(marker(t), "x"), { recursive: true });
    t.request(updateTo("1.3.0"));
    expect(t.run().status).toBe(1);
    expect(t.status()).toMatchObject({
      step: "rollback",
      state: "failed",
      code: "rollbackFailed",
    });
    expect(existsSync(marker(t))).toBe(true);
    // No retry loop: the request waits for an operator.
    expect(existsSync(join(t.updates, "request.json"))).toBe(true);
    expect(t.logs().join("\n")).toContain("could not be removed");
  });

  it("a boot run refuses a previous.env with an extra line", () => {
    const t = setup({ stateful: major });
    const before = killMidLoad(t);
    const previous = join(t.updater, "previous.env");
    writeFileSync(
      previous,
      `${readFileSync(previous, "utf8")}POSTGRES_PASSWORD=x\n`
    );
    const env = t.readEnv();
    expect(t.run().status).toBe(1);
    expect(t.status()).toMatchObject({
      state: "failed",
      code: "rollbackFailed",
    });
    expect(t.readEnv()).toBe(env);
    expect(t.calls().slice(before)).toEqual([]);
    expect(existsSync(marker(t))).toBe(true);
  });

  it("TERM during a boot recovery keeps the marker", () => {
    const t = setup({ stateful: major });
    killMidLoad(t);
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_KILL: "up" }).status).not.toBe(0);
    expect(t.status()).toMatchObject({
      step: "rollback",
      state: "failed",
      code: "rollbackFailed",
    });
    expect(readFileSync(marker(t), "utf8")).toBe("from=1.2.0\n");
    expect(existsSync(join(t.updates, "request.json"))).toBe(true);
  });

  it("a boot run without a marker leaves everything alone", () => {
    const t = setup({ stateful: major });
    // A marker-like file in updates/ (the app's reach) means nothing.
    writeFileSync(join(t.updates, "postgres-upgrade.pending"), "from=1.2.0\n");
    expect(t.run().status).toBe(0);
    expect(existsSync(t.statusPath)).toBe(false);
    expect(t.calls()).toEqual([]);
  });

  it("TERM mid-load rolls back and clears the marker", () => {
    const t = setup({ stateful: major });
    t.request(updateTo("1.3.0"));
    expect(t.run({ STUB_KILL: "pgload" }).status).not.toBe(0);
    expect(t.status()).toMatchObject({
      state: "rolled_back",
      code: "interrupted",
    });
    expect(t.readEnv()).toBe(t.env);
    expect(existsSync(marker(t))).toBe(false);
  });

  it("restore of a pre-upgrade backup keeps the committed postgres major", () => {
    const t = setup({ current: "1.3.0", stateful: major });
    t.request(restoreOf("1.2.0"));
    const result = t.run({ STUB_SNAPSHOT: "restore" });
    expect(result.status, result.stderr).toBe(0);
    const during = readFileSync(join(t.state, "snapshot.env"), "utf8");
    expect(during.split("\n")).toContain("MENARA_VERSION=1.2.0");
    expect(during.split("\n")).toContain(pgLine("1.3.0", major));
    expect(existsSync(join(t.state, "snapshot.marker"))).toBe(false);
    expect(t.readEnv()).toBe(t.env);
    expect(highWater(t).split("\n")).toContain(pgLine("1.3.0", major));
    const calls = t.dockerCalls();
    expect(calls).toContain(
      "docker compose run --rm --no-deps app menara restore local:menara/2026-11-08T023000.000Z-a1b2c3-1.2.0/ [1.2.0]"
    );
    expect(calls.some((c) => c.includes(" postgres"))).toBe(false);
    expect(calls.some((c) => c.includes("--database-only"))).toBe(false);
  });

  it("a restore that raises the postgres major commits it on success", () => {
    const t = setup({ stateful: major });
    t.request(restoreOf("1.3.0"));
    const result = t.run({ STUB_SNAPSHOT: "restore" });
    expect(result.status, result.stderr).toBe(0);
    expect(t.dockerCalls().map(step)).toEqual([
      "disk",
      "docker compose run --rm --no-deps app menara backup run --trigger restore [1.2.0]",
      "docker compose pull [1.3.0]",
      "docker compose rm --stop --force app terminal [1.3.0]",
      // The restore loads into the new major's cluster, made first.
      "pginit [1.3.0]",
      "docker compose up -d --wait --wait-timeout 180 postgres [1.3.0]",
      "docker compose run --rm --no-deps app menara restore local:menara/2026-11-08T023000.000Z-a1b2c3-1.3.0/ [1.3.0]",
      "docker compose up -d --wait --wait-timeout 180 [1.3.0]",
    ]);
    expect(readFileSync(join(t.state, "snapshot.marker"), "utf8")).toBe(
      "from=1.2.0\n"
    );
    expect(t.status()).toMatchObject({ state: "succeeded", restored: true });
    expect(t.readEnv().split("\n")).toContain(pgLine("1.3.0", major));
    expect(highWater(t).split("\n")).toContain(pgLine("1.3.0", major));
    expect(existsSync(marker(t))).toBe(false);
  });

  it("a restore that raises the postgres major commits it once the data is loaded", () => {
    const t = setup({ stateful: major });
    t.request(restoreOf("1.3.0"));
    expect(t.run({ STUB_HEALTH_FAIL_VERSION: "1.3.0" }).status).toBe(1);
    expect(t.status()).toMatchObject({
      state: "failed",
      code: "restoreFailed",
    });
    expect(t.readEnv().split("\n")).toContain(pgLine("1.3.0", major));
    expect(highWater(t).split("\n")).toContain(pgLine("1.3.0", major));
    expect(existsSync(marker(t))).toBe(false);
    // The next (boot) run leaves the new major alone.
    const status = readFileSync(t.statusPath, "utf8");
    const before = t.calls().length;
    expect(t.run().status).toBe(0);
    expect(t.calls().slice(before)).toEqual([]);
    expect(readFileSync(t.statusPath, "utf8")).toBe(status);
    expect(t.readEnv().split("\n")).toContain(pgLine("1.3.0", major));
  });

  it("a restore that raises the postgres major needs disk room for it", () => {
    const t = setup({ stateful: major });
    t.request(restoreOf("1.3.0"));
    expect(t.run({ STUB_DISK: "1000000 1000" }).status).toBe(1);
    expect(t.status()).toMatchObject({
      action: "restore",
      step: "backup",
      state: "refused",
      code: "insufficientDisk",
    });
    // Nothing was stopped, backed up or pinned.
    expect(t.dockerCalls().map(step)).toEqual(["disk"]);
    expect(t.readEnv()).toBe(t.env);
    expect(existsSync(marker(t))).toBe(false);
    expect(existsSync(join(t.updater, "previous.env"))).toBe(false);
  });

  // Before the commit, the old major's cluster still holds the exact
  // pre-restore database, so a failed or interrupted load goes back to it.
  it.each([
    ["fails", { STUB_FAIL: "restore" }],
    ["is interrupted while it loads", { STUB_KILL: "restore" }],
  ])(
    "a restore that raises the postgres major and %s returns to the old cluster",
    (_name, env) => {
      const t = setup({ stateful: major });
      t.request(restoreOf("1.3.0"));
      expect(t.run(env).status).not.toBe(0);
      expect(t.status()).toMatchObject({
        state: "failed",
        code: "restoreFailed",
        // Undoes what the restore already mirrored into Garage.
        safetyBackup: {
          location: "local",
          objectKey: "menara/2026-11-09T100000.000Z-abcdef-1.2.0/",
        },
      });
      expect(t.readEnv()).toBe(t.env);
      expect(highWater(t).split("\n")).toContain(pgLine("1.2.0"));
      expect(existsSync(marker(t))).toBe(false);
      expect(t.dockerCalls().at(-1)).toBe(
        "docker compose up -d --wait --wait-timeout 180 [1.2.0]"
      );
      // The next (boot) run has nothing to recover.
      const before = t.calls().length;
      expect(t.run().status).toBe(0);
      expect(t.calls().slice(before)).toEqual([]);
    }
  );

  it("a restore that raises the postgres major rolls back when app and terminal cannot be removed", () => {
    const t = setup({ stateful: major });
    t.request(restoreOf("1.3.0"));
    expect(t.run({ STUB_FAIL: "rm" }).status).toBe(1);
    expect(t.status()).toMatchObject({
      state: "rolled_back",
      code: "stopFailed",
    });
    const calls = t.dockerCalls();
    expect(calls.some((c) => c.includes("menara restore "))).toBe(false);
    expect(calls.at(-1)).toBe(
      "docker compose up -d --wait --wait-timeout 180 [1.2.0]"
    );
    expect(t.readEnv()).toBe(t.env);
    expect(existsSync(marker(t))).toBe(false);
  });

  it("a restore that raises the postgres major keeps the marker when it cannot return", () => {
    const t = setup({ stateful: major });
    t.request(restoreOf("1.3.0"));
    expect(
      t.run({ STUB_FAIL: "restore", STUB_HEALTH_FAIL_VERSION: "1.2.0" }).status
    ).toBe(1);
    expect(t.status()).toMatchObject({
      state: "failed",
      code: "rollbackFailed",
    });
    expect(highWater(t).split("\n")).toContain(pgLine("1.2.0"));
    expect(readFileSync(marker(t), "utf8")).toBe("from=1.2.0\n");
  });

  it("a restore that raises the postgres major and cannot commit it returns to the old cluster", () => {
    const t = setup({ stateful: major });
    // The second high-water write (the first seeds stateful.env) fails.
    const realMktemp = spawnSync("sh", ["-c", "command -v mktemp"], {
      encoding: "utf8",
    }).stdout.trim();
    writeFileSync(
      join(t.bin, "mktemp"),
      `#!/bin/sh
case "$*" in
  *.stateful.*)
    n=$(cat "$STUB_STATE/stateful-mktemp" 2>/dev/null || echo 0); n=$((n + 1))
    echo "$n" > "$STUB_STATE/stateful-mktemp"
    if [ "$n" = 2 ]; then exit 1; fi ;;
esac
exec ${realMktemp} "$@"
`,
      { mode: 0o755 }
    );
    t.request(restoreOf("1.3.0"));
    expect(t.run().status).toBe(1);
    // The restore ran (Garage may be mirrored): not postgresUpgradeFailed.
    expect(t.status()).toMatchObject({
      state: "failed",
      code: "restoreFailed",
      safetyBackup: { location: "local" },
    });
    expect(t.readEnv()).toBe(t.env);
    expect(highWater(t).split("\n")).toContain(pgLine("1.2.0"));
    expect(existsSync(marker(t))).toBe(false);
  });

  const S3_KEY = "menara-backups/menara/2026-11-08T023000.000Z-a1b2c3-1.3.0/";
  const restoreS3 = (version: string): UpdateRequest => ({
    action: "restore",
    objectKey: S3_KEY,
    version,
    ...by,
    ...at,
  });

  it("a restore that raises the postgres major fetches an S3 backup first", () => {
    const t = setup({ stateful: major });
    t.request(restoreS3("1.3.0"));
    const result = t.run();
    expect(result.status, result.stderr).toBe(0);
    expect(t.dockerCalls().map(step)).toEqual([
      "disk",
      "docker compose run --rm --no-deps app menara backup run --trigger restore [1.2.0]",
      // Stopped so no app backup prunes the copy before the restore reads it.
      "docker compose stop app terminal [1.2.0]",
      // The running images still read the destination from the old cluster.
      `docker compose run --rm --no-deps app menara backup fetch ${S3_KEY} [1.2.0]`,
      "docker compose pull [1.3.0]",
      "docker compose rm --stop --force app terminal [1.3.0]",
      "pginit [1.3.0]",
      "docker compose up -d --wait --wait-timeout 180 postgres [1.3.0]",
      "docker compose run --rm --no-deps app menara restore local:menara/2026-11-08T023000.000Z-a1b2c3-1.3.0/ [1.3.0]",
      "docker compose up -d --wait --wait-timeout 180 [1.3.0]",
    ]);
    expect(t.status()).toMatchObject({ state: "succeeded", restored: true });
    expect(t.readEnv().split("\n")).toContain(pgLine("1.3.0", major));
  });

  it("a restore that keeps the postgres major reads an S3 backup directly", () => {
    const t = setup();
    t.request(restoreS3("1.2.0"));
    expect(t.run().status).toBe(0);
    const calls = t.dockerCalls();
    expect(calls.some((c) => c.includes("backup fetch"))).toBe(false);
    expect(calls).toContain(
      `docker compose run --rm --no-deps app menara restore ${S3_KEY} [1.2.0]`
    );
  });

  it.each([
    ["the fetch fails", { STUB_FAIL: "fetch" }, "restoreChecksumMismatch"],
    [
      "the fetch names a key outside the backups dir",
      {
        STUB_FETCH_OUT:
          '{"status":"fetched","localObjectKey":"menara/../../etc/","errorCode":null}',
      },
      "restoreNotFound",
    ],
    [
      "the fetch names a local: key",
      {
        STUB_FETCH_OUT:
          '{"status":"fetched","localObjectKey":"local:menara/x/","errorCode":null}',
      },
      "restoreNotFound",
    ],
    [
      "the fetch prints no result",
      { STUB_FETCH_OUT: "done" },
      "restoreNotFound",
    ],
  ])(
    "a restore that raises the postgres major is refused when %s",
    (_name, env, code) => {
      const t = setup({ stateful: major });
      t.request(restoreS3("1.3.0"));
      expect(t.run(env).status).toBe(1);
      expect(t.status()).toMatchObject({ state: "refused", code });
      const calls = t.dockerCalls();
      expect(calls.some((c) => c.includes("restore local:"))).toBe(false);
      expect(calls.some((c) => c.includes("compose pull"))).toBe(false);
      // Menara runs again, nothing pinned.
      expect(calls.at(-1)).toBe(
        "docker compose up -d --wait --wait-timeout 180 [1.2.0]"
      );
      expect(t.readEnv()).toBe(t.env);
      expect(existsSync(marker(t))).toBe(false);
      expect(existsSync(join(t.updater, "previous.env"))).toBe(false);
    }
  );

  it("TERM during the fetch brings Menara back without pinning", () => {
    const t = setup({ stateful: major });
    t.request(restoreS3("1.3.0"));
    expect(t.run({ STUB_KILL: "fetch" }).status).not.toBe(0);
    expect(t.status()).toMatchObject({ state: "failed", code: "interrupted" });
    expect(t.dockerCalls().at(-1)).toBe(
      "docker compose up -d --wait --wait-timeout 180 [1.2.0]"
    );
    expect(t.readEnv()).toBe(t.env);
    expect(existsSync(marker(t))).toBe(false);
  });

  it.each([
    [
      "is refused",
      { STUB_RESTORE_REFUSE: "restoreKeyMismatch" },
      "restoreKeyMismatch",
    ],
    [
      "cannot start the new postgres",
      { STUB_FAIL: "pgup" },
      "postgresUpgradeFailed",
    ],
    [
      "cannot initialize the new cluster",
      { STUB_FAIL: "pginit" },
      "postgresUpgradeFailed",
    ],
    ["is interrupted before it loads", { STUB_KILL: "pgup" }, "interrupted"],
    [
      "is interrupted while the new cluster is made",
      { STUB_KILL: "pginit" },
      "interrupted",
    ],
  ])(
    "a restore that raises the postgres major and %s rolls back",
    (_name, env, code) => {
      const t = setup({ stateful: major });
      t.request(restoreOf("1.3.0"));
      expect(t.run(env).status).not.toBe(0);
      expect(t.status()).toMatchObject({ state: "rolled_back", code });
      expect(t.readEnv()).toBe(t.env);
      expect(highWater(t).split("\n")).toContain(pgLine("1.2.0"));
      expect(existsSync(marker(t))).toBe(false);
    }
  );
});

describe("update.sh and a run that never finished", () => {
  const stale = {
    runId: "20261109T200000Z-0a0b0c0d",
    action: "update",
    version: "1.3.0",
    from: "1.2.0",
    step: "migrate",
    state: "running",
    code: null,
    startedAt: "2026-11-09T20:00:00Z",
    finishedAt: null,
    logTail: ['step: migrate "state":"running","code":null,'],
  };

  it("records a status left running as failed/interrupted, without a request", () => {
    const t = setup();
    writeFileSync(t.statusPath, `${JSON.stringify(stale)}\n`);
    expect(t.run().status).toBe(0);
    const status = t.status();
    expect(status).toMatchObject({
      runId: stale.runId,
      step: "migrate",
      state: "failed",
      code: "interrupted",
      logTail: stale.logTail,
    });
    expect(status.finishedAt).not.toBeNull();
    expect(statSync(t.statusPath).mode & 0o777).toBe(0o640);
    expect(t.calls()).toEqual([]);
  });

  it("leaves a finished status alone", () => {
    const t = setup();
    const done = `${JSON.stringify({ ...stale, state: "succeeded", step: "done", finishedAt: "2026-11-09T20:05:00Z" })}\n`;
    writeFileSync(t.statusPath, done);
    expect(t.run().status).toBe(0);
    expect(readFileSync(t.statusPath, "utf8")).toBe(done);
  });

  it("leaves a running status alone while another run holds the lock", () => {
    const t = setup();
    writeFileSync(t.statusPath, `${JSON.stringify(stale)}\n`);
    mkdirSync(t.updater, { mode: 0o700 });
    const lock = join(t.updater, ".lock");
    writeFileSync(lock, "");
    expect(t.run({}, ["flock", lock, "sh"]).status).toBe(0);
    expect(t.status().state).toBe("running");
  });
});

describe("update request file", () => {
  it("serializes the canonical single line update.sh accepts", () => {
    expect(serializeUpdateRequest(updateTo("1.3.0-beta.2"))).toBe(
      '{"action":"update","version":"1.3.0-beta.2","requestedBy":"0195f0c2-7d1e-7abc-8def-0123456789ab","requestedAt":"2026-11-09T10:00:00.000Z"}\n'
    );
  });

  it.each([
    { ...updateTo("1.2.3; rm -rf /") },
    { ...updateTo("v1.2.3") },
    { ...updateTo("1.2.3"), extra: true },
    {
      action: "restore",
      objectKey: "local:a/../b/",
      version: "1.2.0",
      ...by,
      ...at,
    },
  ])("rejects %o", (input) => {
    expect(updateRequestSchema.safeParse(input).success).toBe(false);
  });
});
