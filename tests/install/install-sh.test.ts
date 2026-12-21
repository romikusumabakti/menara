import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { hostTools, lintToolAvailable } from "../support/host-tools";

// ops/install/install.sh runs as root on a systemd Linux host. Here only its
// --dry-run runs (unprivileged, against a temp root through
// MENARA_INSTALL_ROOT and a fake host through MENARA_INSTALL_SYSROOT, both
// honored with --dry-run only), with stub `docker`, `curl`, `id`, `uname`,
// `dpkg` and `dpkg-query` on PATH next to plain host tools only
// (support/host-tools): the host running the tests is never probed. A dry
// run reads (release assets, the old .env, volumes) but changes nothing; it
// prints every action it would take.

const REPO = join(__dirname, "..", "..");
const SCRIPT = join(REPO, "ops/install/install.sh");
const COMPOSE = join(REPO, "ops/install/compose.yaml");
const ENV_EXAMPLE = join(REPO, "ops/install/env.example");
const WORKFLOW = join(REPO, ".github/workflows/release.yml");

const STUB_DOCKER = `#!/bin/sh
printf 'docker %s\\n' "$*" >> "$STUB_LOG"
case "$1 $2" in
  "compose version") echo "Docker Compose version v\${STUB_COMPOSE_VERSION:-2.40.0}" ;;
  "version "|"version --format")
    if [ -n "\${STUB_DOCKER_PODMAN:-}" ]; then echo "Client:       Podman Engine"; echo "Version:      5.4.0"; exit 0; fi
    echo "Client: Docker Engine - Community"; echo " Version:           29.5.3" ;;
  "info "|"info --format")
    if [ -n "\${STUB_DOCKER_INFO_FAIL:-}" ]; then
      echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" >&2
      exit 1
    fi
    echo " Server Version: 29.5.3"; echo " Name: \${STUB_DOCKER_INFO_NAME:-docker-host}" ;;
  "volume inspect")
    if [ -n "\${STUB_DOCKER_DOWN:-}" ]; then
      echo "Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?" >&2
      exit 1
    fi
    for v in \${STUB_VOLUMES:-}; do [ "$v" = "$3" ] && { echo '[{}]'; exit 0; }; done
    echo "Error response from daemon: get $3: no such volume" >&2
    exit 1 ;;
  "ps -aq")
    case "$*" in *"volume=\${STUB_BUSY_VOLUME:-none}") echo 0123abcd ;; esac ;;
  "ps -q")
    [ -n "\${STUB_OLD_RUNNING:-}" ] && echo 4567cdef ;;
  "image ls")
    [ -n "\${STUB_IMAGES:-}" ] && printf '%s\\n' "$STUB_IMAGES" ;;
esac
# Read-only queries of install.sh --migrate-from.
case "$*" in
  *" exec -T postgres "*deployments*) echo "\${STUB_DEPLOYS:-0}" ;;
  *" exec -T postgres "*auto_update*) echo "\${STUB_AUTO_UPDATE-f}" ;;
  *" exec -T valkey "*) echo "\${STUB_QUEUED:-0}" ;;
  "run --rm --pull never "*) echo "\${STUB_SPACE:-2000 1000000}" ;;
  # install.sh's probe of a Postgres volume's cluster directories: one line
  # per entry it prints.
  "run --rm --network none "*PG_VERSION*)
    [ -z "\${STUB_PG_PROBE_FAIL:-}" ] || exit 125
    printf '%s\\n' "\${STUB_PG_DIRS:-}" ;;
esac
exit 0
`;

const STUB_CURL = `#!/bin/sh
printf 'curl-argv %s\n' "$*" >> "$STUB_LOG"
out=; url=; cfg=
while [ $# -gt 0 ]; do
  case $1 in
    -o) out=$2; shift ;;
    -K) cfg=$2; shift ;;
    -w|--max-time|--proto|--proto-redir|-H|--aws-sigv4) shift ;;
    -*) ;;
    *) url=$1 ;;
  esac
  shift
done
printf 'curl %s\\n' "$url" >> "$STUB_LOG"
emit() { if [ -n "$out" ]; then cat > "$out"; else cat; fi; }
case $url in
  https://api.github.com/repos/romikusumabakti/menara/releases/latest)
    printf '{"url":"x","tag_name": "v1.3.0","prerelease":false}' | emit ;;
  "https://api.github.com/repos/romikusumabakti/menara/releases?per_page=1")
    printf '[{"tag_name":"v1.4.0-beta.1","prerelease":true}]' | emit ;;
  https://github.com/romikusumabakti/menara/releases/download/v*)
    rest=\${url#*/download/v}; ver=\${rest%%/*}; asset=\${rest#*/}
    [ -f "$STUB_RELEASES/$ver/$asset" ] || exit 22
    emit < "$STUB_RELEASES/$ver/$asset" ;;
  https://r2.example.test/menara-dr/*)
    # The S3 keys must come from the -K config file.
    grep -qF "user = \\"AKIDRESTORE:$STUB_S3_SECRET\\"" "$cfg" || exit 67
    key=\${url#https://r2.example.test/menara-dr/}
    [ -f "$STUB_S3/$key" ] || exit 22
    emit < "$STUB_S3/$key" ;;
  *) exit 6 ;;
esac
`;

// The host as install.sh sees it: root, amd64, no distribution Docker package.
const HOST_STUBS = {
  id: '#!/bin/sh\n[ "$1" = -u ] && echo 0\n',
  uname: '#!/bin/sh\n[ "$1" = -m ] && echo x86_64 || echo Linux\n',
  dpkg: '#!/bin/sh\n[ "$1" = --print-architecture ] && echo amd64\n',
  "dpkg-query": "#!/bin/sh\nexit 1\n",
  // Sizes for the --migrate-from disk check: KiB in the old backups/ and KiB
  // free on the new install dir's filesystem.
  du: `#!/bin/sh\nprintf '%s\\t%s\\n' "\${STUB_BACKUPS_KIB:-0}" "$2"\n`,
  df: `#!/bin/sh\nprintf 'Filesystem 1024-blocks Used Available Capacity Mounted on\\n/dev/x 1 1 %s 1%% %s\\n' "\${STUB_DIR_FREE:-1000000}" "$2"\n`,
};

const IMAGE_NAMES = {
  app: "ghcr.io/romikusumabakti/menara",
  postgres: "docker.io/library/postgres",
  valkey: "docker.io/valkey/valkey",
  garage: "docker.io/dxflrs/garage",
  imgproxy: "ghcr.io/imgproxy/imgproxy",
  caddy: "docker.io/library/caddy",
};

function image(name: string, version: string) {
  const digest = createHash("sha256")
    .update(`${name}@${version}`)
    .digest("hex");
  return `${name}:${version}@sha256:${digest}`;
}

const fileSha256 = (path: string) =>
  createHash("sha256").update(readFileSync(path)).digest("hex");

// tags: an image's tag when not the release version (e.g. postgres "19").
function releaseJson(version: string, tags: Record<string, string> = {}) {
  return JSON.stringify({
    version,
    minFrom: "0.1.0",
    images: Object.fromEntries(
      Object.entries(IMAGE_NAMES).map(([k, n]) => [
        k,
        image(n, tags[k] ?? version),
      ])
    ),
    assets: {
      "compose.yaml": fileSha256(COMPOSE),
      "update.sh": fileSha256(join(REPO, "ops/install/update.sh")),
    },
    notesUrl: `https://github.com/romikusumabakti/menara/releases/tag/v${version}`,
  });
}

const S3_SECRET = "s3-restore-Secret/value+1";

// Values that must never appear in the output.
const OLD_SECRETS = {
  POSTGRES_PASSWORD: "pg-Old!pass+word",
  BETTER_AUTH_SECRET: "auth-Old/secret=",
  SECRETS_KEY: Buffer.alloc(32, 7).toString("base64"),
  MICROSOFT_CLIENT_SECRET: "ms-Old-secret",
  RESEND_API_KEY: "re_old_resend_key",
  S3_SECRET_KEY: "s3-old-secret-value",
  GARAGE_RPC_SECRET: "a1".repeat(32),
  GARAGE_ADMIN_TOKEN: "garage-admin-old",
  IMGPROXY_KEY: "b2".repeat(32),
  IMGPROXY_SALT: "c3".repeat(32),
};

const OLD_ENV = [
  "# old stack",
  `POSTGRES_PASSWORD=${OLD_SECRETS.POSTGRES_PASSWORD}`,
  `DATABASE_URL=postgres://postgres:${encodeURIComponent(OLD_SECRETS.POSTGRES_PASSWORD)}@menara-postgres:5432/menara`,
  "BETTER_AUTH_URL=https://app.example.test",
  `BETTER_AUTH_SECRET=${OLD_SECRETS.BETTER_AUTH_SECRET}`,
  `SECRETS_KEY=${OLD_SECRETS.SECRETS_KEY}`,
  "MICROSOFT_CLIENT_ID=ms-client-id-value",
  "MICROSOFT_TENANT_ID=ms-tenant-id-value",
  `MICROSOFT_CLIENT_SECRET=${OLD_SECRETS.MICROSOFT_CLIENT_SECRET}`,
  `RESEND_API_KEY=${OLD_SECRETS.RESEND_API_KEY}`,
  "BRAND=acme",
  "ACCESS_DEFAULT_POLICY_NAME=Example Internal",
  "S3_ACCESS_KEY=GKold0123456789abcdef0123",
  `S3_SECRET_KEY=${OLD_SECRETS.S3_SECRET_KEY}`,
  `GARAGE_RPC_SECRET=${OLD_SECRETS.GARAGE_RPC_SECRET}`,
  `GARAGE_ADMIN_TOKEN=${OLD_SECRETS.GARAGE_ADMIN_TOKEN}`,
  `IMGPROXY_KEY=${OLD_SECRETS.IMGPROXY_KEY}`,
  `IMGPROXY_SALT=${OLD_SECRETS.IMGPROXY_SALT}`,
  "SITE_ADDRESS=app.example.test",
  "",
].join("\n");

const LEGACY_VOLUMES =
  "menara_postgres_data menara_valkey_data menara_garage_meta menara_garage_data menara_caddy_data menara_caddy_config";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true });
});

function setup({ docker = true }: { docker?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "install-sh-"));
  roots.push(root);
  const bin = join(root, "bin");
  const opt = join(root, "opt");
  const releases = join(root, "releases");
  mkdirSync(bin);
  mkdirSync(opt);
  const hostBin = hostTools(join(root, "host-bin"));
  if (docker) writeFileSync(join(bin, "docker"), STUB_DOCKER, { mode: 0o755 });
  for (const [name, body] of Object.entries({
    ...HOST_STUBS,
    curl: STUB_CURL,
  })) {
    writeFileSync(join(bin, name), body, { mode: 0o755 });
  }
  // An Ubuntu 24.04 host with systemd.
  const sysroot = join(root, "sysroot");
  mkdirSync(join(sysroot, "etc"), { recursive: true });
  mkdirSync(join(sysroot, "run/systemd/system"), { recursive: true });
  writeFileSync(
    join(sysroot, "etc/os-release"),
    'ID=ubuntu\nVERSION_ID="24.04"\nVERSION_CODENAME=noble\nUBUNTU_CODENAME=noble\n'
  );
  for (const version of ["1.2.0", "1.3.0", "1.4.0-beta.1"]) {
    const d = join(releases, version);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "release.json"), releaseJson(version));
    for (const asset of [
      "compose.yaml",
      "env.example",
      "update.sh",
      "menara-updater@.path",
      "menara-updater@.service",
    ]) {
      copyFileSync(join(REPO, "ops/install", asset), join(d, asset));
    }
  }
  const log = join(root, "stub.log");
  writeFileSync(log, "");
  return {
    root,
    bin,
    hostBin,
    sysroot,
    opt,
    releases,
    log,
    dir: join(opt, "menara"),
  };
}

type Ctx = ReturnType<typeof setup>;

function install(
  ctx: Ctx,
  args: string[],
  env: Record<string, string> = {},
  { piped = false, cwd }: { piped?: boolean; cwd?: string } = {}
) {
  // piped: as `curl … | sh -s -- <args>`, the script on stdin.
  const result = spawnSync(
    "sh",
    piped ? ["-s", "--", ...args] : [SCRIPT, ...args],
    {
      encoding: "utf8",
      cwd,
      input: piped ? readFileSync(SCRIPT, "utf8") : undefined,
      env: {
        PATH: `${ctx.bin}:${ctx.hostBin}`,
        HOME: ctx.root,
        MENARA_INSTALL_ROOT: ctx.opt,
        MENARA_INSTALL_SYSROOT: ctx.sysroot,
        STUB_LOG: ctx.log,
        STUB_RELEASES: ctx.releases,
        STUB_S3: join(ctx.root, "s3"),
        STUB_S3_SECRET: S3_SECRET,
        ...env,
      },
    }
  );
  return { ...result, all: `${result.stdout}${result.stderr}` };
}

function inOrder(text: string, markers: string[]) {
  let at = -1;
  for (const m of markers) {
    const i = text.indexOf(m, at + 1);
    expect(i, `"${m}" after position ${at}`).toBeGreaterThan(at);
    at = i;
  }
}

function writeBackup(ctx: Ctx, version: string, key: string) {
  const backup = join(ctx.root, "2026-11-08T023000.000Z-a1b2c3-1.2.0");
  mkdirSync(backup);
  const fingerprint = createHash("sha256")
    .update(key)
    .digest("hex")
    .slice(0, 16);
  writeFileSync(
    join(backup, "manifest.json"),
    `${JSON.stringify(
      {
        format: 1,
        version,
        createdAt: "2026-11-08T02:30:00.000Z",
        database: { file: "database.dump", sha256: "0".repeat(64), bytes: 1 },
        garage: { objects: 0, bytes: 0 },
        secretsKeyFingerprint: fingerprint,
      },
      null,
      2
    )}\n`
  );
  const keyFile = join(ctx.root, "secrets-key");
  writeFileSync(keyFile, `${key}\n`, { mode: 0o600 });
  return { backup, keyFile };
}

describe("install.sh --dry-run", () => {
  it("prints the install in order and changes nothing", () => {
    const ctx = setup();
    const r = install(ctx, [
      "--dry-run",
      "--version",
      "v1.2.0",
      "--dir",
      ctx.dir,
      "--hostname",
      "app.example.test",
    ]);
    expect(r.status, r.all).toBe(0);
    inOrder(r.stdout, [
      "==> Docker",
      "==> Install dir",
      `+ install -d -m 0755 ${ctx.dir}`,
      `+ install -d -m 1770 -o 0 -g 1001 ${ctx.dir}/updates`,
      `+ install -d -m 0750 -o 1001 -g 1001 ${ctx.dir}/backups`,
      "==> .env",
      `${ctx.dir}/.env (0600)`,
      "==> Updater",
      `+ install -d -m 0700 -o 0 -g 0 ${ctx.dir}/.updater`,
      `+ install -m 0700 -o 0 -g 0 `,
      `${ctx.dir}/.updater/update.sh`,
      "+ systemctl enable menara-updater@menara.service",
      "+ systemctl enable --now menara-updater@menara.path",
      "==> Start",
      `docker compose -f ${ctx.dir}/compose.yaml pull`,
      `docker compose -f ${ctx.dir}/compose.yaml up -d --wait`,
      "https://app.example.test",
      "SECRETS_KEY",
    ]);
    // The keys written, never their values.
    for (const key of [
      "COMPOSE_PROJECT_NAME",
      "MENARA_DIR",
      "MENARA_VERSION",
      "MENARA_IMAGE",
      "CADDY_IMAGE",
      "MENARA_HTTP_PORT",
      "BETTER_AUTH_URL",
      "POSTGRES_PASSWORD",
      "DATABASE_URL",
      "SECRETS_KEY",
      "S3_ACCESS_KEY",
    ]) {
      expect(r.stdout).toContain(key);
    }
    expect(r.stdout).not.toMatch(/SECRETS_KEY=\S/);
    // No updater shared between instances.
    expect(r.stdout).not.toContain("/usr/local/lib/menara");
    expect(r.stdout).not.toMatch(/[A-Za-z0-9+/]{43}=/);
    expect(existsSync(ctx.dir)).toBe(false);
    // Read-only calls only: the release assets and the Docker check.
    const calls = readFileSync(ctx.log, "utf8");
    expect(calls).toContain(
      "curl https://github.com/romikusumabakti/menara/releases/download/v1.2.0/release.json"
    );
    expect(calls).not.toMatch(
      /docker compose (?!version)|docker run|docker volume create/
    );
  });

  it("uses the latest stable release without --version", () => {
    const ctx = setup();
    const r = install(ctx, ["--dry-run", "--dir", ctx.dir]);
    expect(r.status, r.all).toBe(0);
    expect(r.stdout).toContain("menara 1.3.0 (stable)");
    // No hostname: localhost on the HTTP port.
    expect(r.stdout).toContain("http://localhost:8080");
  });

  it("uses the newest release on the beta channel and turns auto-update on", () => {
    const ctx = setup();
    const r = install(ctx, [
      "--dry-run",
      "--channel",
      "beta",
      "--dir",
      ctx.dir,
      "--http-port",
      "8090",
    ]);
    expect(r.status, r.all).toBe(0);
    expect(r.stdout).toContain("menara 1.4.0-beta.1 (beta)");
    expect(r.stdout).toContain("update_channel = 'beta', auto_update = true");
    expect(r.stdout).toContain("http://localhost:8090");
  });

  it("works piped to sh -s -- (curl | sh), reading nothing from stdin", () => {
    const ctx = setup();
    const r = install(
      ctx,
      ["--dry-run", "--version", "v1.2.0", "--dir", ctx.dir],
      {},
      { piped: true }
    );
    expect(r.status, r.all).toBe(0);
    inOrder(r.stdout, ["==> Docker", "==> .env", "==> Updater", "==> Start"]);
  });

  it("refuses a fresh install over an existing <name>_postgres volume", () => {
    const ctx = setup();
    const r = install(
      ctx,
      ["--dry-run", "--version", "v1.2.0", "--dir", ctx.dir],
      { STUB_VOLUMES: "menara_postgres" }
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("volume menara_postgres already exists");
  });

  it("refuses when Docker cannot say whether the volume exists (daemon down)", () => {
    const ctx = setup();
    const r = install(
      ctx,
      ["--dry-run", "--version", "v1.2.0", "--dir", ctx.dir],
      { STUB_DOCKER_DOWN: "1" }
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("cannot check Docker volume menara_postgres");
    expect(r.stdout).not.toContain("==> Install dir");
  });

  it("refuses Docker Compose older than 2.23.1 (configs.content)", () => {
    const ctx = setup();
    const r = install(
      ctx,
      ["--dry-run", "--version", "v1.2.0", "--dir", ctx.dir],
      { STUB_COMPOSE_VERSION: "2.23.0" }
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Docker Compose 2.23.0 is too old");
    expect(r.stderr).toContain("2.23.1");
    const ok = install(
      ctx,
      ["--dry-run", "--version", "v1.2.0", "--dir", ctx.dir],
      { STUB_COMPOSE_VERSION: "2.23.1" }
    );
    expect(ok.status, ok.all).toBe(0);
  });

  it.each(["compose.yaml", "update.sh"])(
    "refuses a release whose %s does not match release.json",
    (asset) => {
      const ctx = setup();
      writeFileSync(join(ctx.releases, "1.2.0", asset), "# tampered\n");
      const r = install(ctx, [
        "--dry-run",
        "--version",
        "v1.2.0",
        "--dir",
        ctx.dir,
      ]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(`${asset} does not match its sha256`);
    }
  );

  it("refuses to put docker-ce over the distribution's docker.io", () => {
    const ctx = setup({ docker: false });
    writeFileSync(
      join(ctx.bin, "dpkg-query"),
      '#!/bin/sh\ncase "$*" in *docker.io*) printf "install ok installed" ;; *) exit 1 ;; esac\n',
      { mode: 0o755 }
    );
    const r = install(ctx, [
      "--dry-run",
      "--version",
      "v1.2.0",
      "--dir",
      ctx.dir,
    ]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("docker.io package is installed");
    expect(r.stdout).not.toContain("apt-get install");
  });

  it("installs Docker from Docker's repository when it is missing", () => {
    const ctx = setup({ docker: false });
    const r = install(ctx, [
      "--dry-run",
      "--version",
      "v1.2.0",
      "--dir",
      ctx.dir,
    ]);
    expect(r.status, r.all).toBe(0);
    expect(r.stdout).not.toContain("a real run would stop here");
    expect(r.stdout).toContain("https://download.docker.com/linux/ubuntu/gpg");
    expect(r.stdout).toContain("/etc/apt/sources.list.d/docker.sources");
    expect(r.stdout).toContain("apt-get install -y docker-ce docker-ce-cli");
  });

  it("checks the host: root, systemd (notices in a dry run)", () => {
    // The fake host comes from MENARA_INSTALL_SYSROOT, which install.sh
    // honors with --dry-run only (next to MENARA_INSTALL_ROOT in main()); a
    // real run always reads /etc/os-release and /run/systemd/system.
    const ctx = setup();
    writeFileSync(join(ctx.sysroot, "etc/os-release"), "ID=fedora\n");
    rmSync(join(ctx.sysroot, "run/systemd"), { recursive: true });
    writeFileSync(join(ctx.bin, "id"), "#!/bin/sh\necho 1000\n", {
      mode: 0o755,
    });
    const r = install(ctx, [
      "--dry-run",
      "--version",
      "v1.2.0",
      "--dir",
      ctx.dir,
    ]);
    expect(r.status, r.all).toBe(0);
    for (const problem of [
      "run as root",
      "systemd is not running on this host",
    ]) {
      expect(r.stdout).toContain(
        `dry run: a real run would stop here: ${problem}`
      );
    }
    expect(r.stdout).not.toContain("supported (this host: fedora)");
  });

  it("refuses an existing .env without --adopt", () => {
    const ctx = setup();
    mkdirSync(ctx.dir);
    writeFileSync(join(ctx.dir, ".env"), "SECRETS_KEY=keep-me\n");
    const r = install(ctx, [
      "--dry-run",
      "--version",
      "v1.2.0",
      "--dir",
      ctx.dir,
    ]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${ctx.dir}/.env already exists`);
    expect(r.stdout).not.toContain("==> Docker");
    expect(readFileSync(join(ctx.dir, ".env"), "utf8")).toBe(
      "SECRETS_KEY=keep-me\n"
    );
  });

  it.each([
    ["a dir outside the install root", ["--dir", "/srv/menara"], /must be/],
    ["a nested dir", ["--dir", "NESTED"], /must be/],
    ["a bad version", ["--version", "1.2"], /--version/],
    ["a bad channel", ["--channel", "nightly"], /--channel/],
    [
      "a beta version on the stable channel",
      ["--version", "v1.4.0-beta.1", "--channel", "stable"],
      /channel/,
    ],
    ["a bad hostname", ["--hostname", "https://x"], /--hostname/],
    ["a bad port", ["--http-port", "80a"], /--http-port/],
    ["an unknown flag", ["--force"], /unknown/],
    ["an unpublished version", ["--version", "v9.9.9"], /v9\.9\.9/],
  ])("refuses %s", (_label, args, pattern) => {
    const ctx = setup();
    const resolved = args.map((a) => (a === "NESTED" ? `${ctx.opt}/a/b` : a));
    const r = install(ctx, [
      "--dry-run",
      ...(resolved.includes("--dir") ? [] : ["--dir", ctx.dir]),
      ...resolved,
    ]);
    expect(r.status).not.toBe(0);
    expect(r.stderr).toMatch(pattern);
  });

  it("honors MENARA_INSTALL_ROOT only with --dry-run", () => {
    const ctx = setup();
    const r = install(ctx, ["--version", "v1.2.0", "--dir", ctx.dir]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/must be \/opt\/<name>|root/);
  });
});

describe("install.sh --adopt --dry-run", () => {
  function adoptSetup() {
    const ctx = setup();
    const oldEnv = join(ctx.root, "old.env");
    writeFileSync(oldEnv, OLD_ENV, { mode: 0o600 });
    return { ctx, oldEnv };
  }

  it("copies the named keys without printing them, keeps the volumes and adopts before up", () => {
    const { ctx, oldEnv } = adoptSetup();
    const r = install(
      ctx,
      [
        "--dry-run",
        "--version",
        "v1.2.0",
        "--dir",
        ctx.dir,
        "--adopt",
        oldEnv,
        "--http-port",
        "80",
      ],
      { STUB_VOLUMES: LEGACY_VOLUMES }
    );
    expect(r.status, r.all).toBe(0);
    for (const key of [
      "POSTGRES_PASSWORD",
      "BETTER_AUTH_SECRET",
      "SECRETS_KEY",
      "MICROSOFT_CLIENT_ID",
      "MICROSOFT_TENANT_ID",
      "MICROSOFT_CLIENT_SECRET",
      "RESEND_API_KEY",
      "BRAND",
      "ACCESS_DEFAULT_POLICY_NAME",
      "S3_ACCESS_KEY",
      "S3_SECRET_KEY",
      "DATABASE_URL",
      "BETTER_AUTH_URL",
    ]) {
      expect(r.stdout).toMatch(new RegExp(`copied .*\\b${key}\\b`));
    }
    for (const value of Object.values(OLD_SECRETS)) {
      expect(r.all).not.toContain(value);
    }
    expect(r.all).not.toContain("ms-client-id-value");
    // The old container hostname is replaced by the service name.
    expect(r.stdout).toContain("DATABASE_URL: host set to postgres");
    expect(r.stdout).toContain("MENARA_VOLUME_POSTGRES=menara_postgres_data");
    expect(r.stdout).toContain("MENARA_VOLUME_GARAGE_DATA=menara_garage_data");
    inOrder(r.stdout, [
      "==> Docker",
      "==> Install dir",
      "==> .env",
      "==> Updater",
      "==> Adopt",
      `docker compose -f ${ctx.dir}/compose.yaml up -d --wait --wait-timeout 300 postgres`,
      `docker compose -f ${ctx.dir}/compose.yaml run --rm migrate menara migrate --adopt`,
      "==> Start",
      `docker compose -f ${ctx.dir}/compose.yaml up -d --wait`,
      "https://app.example.test",
    ]);
    // No beta settings and no generated SECRETS_KEY in adopt mode.
    expect(r.stdout).not.toContain("update_channel");
    expect(r.stdout).not.toContain("warning:");
  });

  it("keeps the old stack's Caddy port 80 by default and warns when overridden", () => {
    const { ctx, oldEnv } = adoptSetup();
    const args = [
      "--dry-run",
      "--version",
      "v1.2.0",
      "--dir",
      ctx.dir,
      "--adopt",
      oldEnv,
    ];
    const kept = install(ctx, args, { STUB_VOLUMES: LEGACY_VOLUMES });
    expect(kept.status, kept.all).toBe(0);
    expect(kept.stdout).toContain("Caddy on 127.0.0.1:80;");
    const moved = install(ctx, [...args, "--http-port", "8080"], {
      STUB_VOLUMES: LEGACY_VOLUMES,
    });
    expect(moved.status, moved.all).toBe(0);
    expect(moved.stdout).toContain(
      "warning: the old stack served on 127.0.0.1:80; with --http-port 8080"
    );
  });

  it("refuses while the old stack still uses the database volume", () => {
    const { ctx, oldEnv } = adoptSetup();
    const r = install(
      ctx,
      ["--dry-run", "--version", "v1.2.0", "--dir", ctx.dir, "--adopt", oldEnv],
      {
        STUB_VOLUMES: LEGACY_VOLUMES,
        STUB_BUSY_VOLUME: "menara_postgres_data",
      }
    );
    expect(r.status).toBe(1);
    // `docker ps -a`: a stopped container of the old stack counts too.
    expect(r.stderr).toContain("menara_postgres_data is in use");
    expect(readFileSync(ctx.log, "utf8")).toContain(
      "docker ps -aq --filter volume=menara_postgres_data"
    );
  });

  it("refuses when the old database volume is missing", () => {
    const { ctx, oldEnv } = adoptSetup();
    const r = install(ctx, [
      "--dry-run",
      "--version",
      "v1.2.0",
      "--dir",
      ctx.dir,
      "--adopt",
      oldEnv,
    ]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("menara_postgres_data");
  });

  it("refuses an old .env without SECRETS_KEY", () => {
    const { ctx } = adoptSetup();
    const oldEnv = join(ctx.root, "partial.env");
    writeFileSync(
      oldEnv,
      OLD_ENV.split("\n")
        .filter((l) => !l.startsWith("SECRETS_KEY="))
        .join("\n")
    );
    const r = install(
      ctx,
      ["--dry-run", "--version", "v1.2.0", "--dir", ctx.dir, "--adopt", oldEnv],
      { STUB_VOLUMES: LEGACY_VOLUMES }
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("SECRETS_KEY");
  });

  describe("the old Postgres volume", () => {
    // Release 1.2.0 with Postgres 19; the probe prints the volume's entries
    // that hold a cluster (<major>/docker/PG_VERSION).
    const adoptOn19 = (env: Record<string, string>) => {
      const { ctx, oldEnv } = adoptSetup();
      writeFileSync(
        join(ctx.releases, "1.2.0", "release.json"),
        releaseJson("1.2.0", { postgres: "19" })
      );
      const r = install(
        ctx,
        [
          "--dry-run",
          "--version",
          "v1.2.0",
          "--dir",
          ctx.dir,
          "--adopt",
          oldEnv,
        ],
        { STUB_VOLUMES: LEGACY_VOLUMES, ...env }
      );
      return { ctx, r };
    };

    it("refuses a volume holding only an older major", () => {
      const { r } = adoptOn19({ STUB_PG_DIRS: "18" });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(
        "--adopt: volume menara_postgres_data holds Postgres 18 data, not Postgres 19 (this release's): upgrade the old stack's Postgres to 19 first, or install a release whose Postgres is 18"
      );
      expect(r.stdout).not.toContain("==> Docker");
      expect(r.stdout).not.toContain("==> Install dir");
    });

    it("refuses the pre-18 layout (data/PG_VERSION) as an older major", () => {
      const { r } = adoptOn19({ STUB_PG_DIRS: "data 17" });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("holds Postgres 17 data, not Postgres 19");
    });

    it("refuses a cluster at the volume's top (mounted at .../data) as an older major", () => {
      const { r } = adoptOn19({ STUB_PG_DIRS: "root 17" });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(
        "--adopt: volume menara_postgres_data holds Postgres 17 data, not Postgres 19 (this release's)"
      );
      expect(r.stdout).not.toContain("==> Install dir");
    });

    it("proceeds when the volume holds the target major, read-only with the release's postgres image", () => {
      const { ctx, r } = adoptOn19({
        STUB_PG_DIRS: "18\n19\nlost+found\n0x19",
      });
      expect(r.status, r.all).toBe(0);
      const pg = image(IMAGE_NAMES.postgres, "19");
      expect(readFileSync(ctx.log, "utf8")).toContain(
        `docker run --rm --network none --user 0 -v menara_postgres_data:/v:ro --entrypoint sh ${pg} -c`
      );
    });

    it("proceeds on an empty volume", () => {
      const { r } = adoptOn19({ STUB_PG_DIRS: "" });
      expect(r.status, r.all).toBe(0);
    });

    it("refuses a volume holding a newer major", () => {
      const { r } = adoptOn19({ STUB_PG_DIRS: "19\n20" });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(
        "--adopt: volume menara_postgres_data holds Postgres 20 data, newer than this release's Postgres 19: install a release whose Postgres is 20 or later"
      );
      expect(r.stdout).not.toContain("==> Install dir");
    });

    it("refuses when the probe fails", () => {
      const { r } = adoptOn19({ STUB_PG_PROBE_FAIL: "1" });
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(
        "--adopt: cannot read the Postgres data directories in volume menara_postgres_data"
      );
    });
  });

  it("allows an existing .env in the dir in adopt mode and keeps a copy", () => {
    const { ctx, oldEnv } = adoptSetup();
    mkdirSync(ctx.dir);
    writeFileSync(join(ctx.dir, ".env"), "MENARA_VERSION=1.1.0\n");
    const r = install(
      ctx,
      ["--dry-run", "--version", "v1.2.0", "--dir", ctx.dir, "--adopt", oldEnv],
      { STUB_VOLUMES: LEGACY_VOLUMES }
    );
    expect(r.status, r.all).toBe(0);
    expect(r.stdout).toMatch(/\+ cp -p .*\/\.env .*\/\.env\.pre-adopt-/);
  });
});

describe("install.sh --migrate-from --dry-run", () => {
  // An install of the product under a previous (fictional) name: keys
  // OLDTOOL_*, compose project oldtool-beta in /opt/oldtool-beta, updater
  // units oldtool-updater@oldtool-beta.*, the database volume kept from an
  // adopted stack through OLDTOOL_VOLUME_POSTGRES.
  const pin = (name: string) => image(name, "0.7.9");
  const SECRET_VALUES = {
    POSTGRES_PASSWORD: "0f1e2d3c4b5a69788796a5b4c3d2e1f0",
    BETTER_AUTH_SECRET: "old-auth/Secret=",
    SECRETS_KEY: Buffer.alloc(32, 5).toString("base64"),
    S3_SECRET_KEY: "d4".repeat(32),
    GARAGE_RPC_SECRET: "e5".repeat(32),
    GARAGE_ADMIN_TOKEN: "old-garage-admin",
    IMGPROXY_KEY: "f6".repeat(32),
    IMGPROXY_SALT: "a7".repeat(32),
  };
  const S = SECRET_VALUES;
  const oldEnv = ({
    user = "postgres",
    db = "acme_ops" as string | null,
  }: {
    user?: string;
    db?: string | null;
  } = {}) =>
    [
      "# written by the old installer",
      "COMPOSE_PROJECT_NAME=oldtool-beta",
      "OLDTOOL_DIR=/opt/oldtool-beta",
      "OLDTOOL_VERSION=0.7.9",
      `OLDTOOL_IMAGE=${pin("ghcr.io/romikusumabakti/oldtool")}`,
      `POSTGRES_IMAGE=${pin(IMAGE_NAMES.postgres)}`,
      `VALKEY_IMAGE=${pin(IMAGE_NAMES.valkey)}`,
      `GARAGE_IMAGE=${pin(IMAGE_NAMES.garage)}`,
      `IMGPROXY_IMAGE=${pin(IMAGE_NAMES.imgproxy)}`,
      `CADDY_IMAGE=${pin(IMAGE_NAMES.caddy)}`,
      "OLDTOOL_HTTP_PORT=8090",
      "BETTER_AUTH_URL=https://beta.example.test",
      `POSTGRES_USER=${user}`,
      ...(db === null ? [] : [`POSTGRES_DB=${db}`]),
      `POSTGRES_PASSWORD=${S.POSTGRES_PASSWORD}`,
      `DATABASE_URL=postgres://${user}:${S.POSTGRES_PASSWORD}@postgres:5432/${db ?? "oldtool"}`,
      `BETTER_AUTH_SECRET=${S.BETTER_AUTH_SECRET}`,
      `SECRETS_KEY=${S.SECRETS_KEY}`,
      "",
      `GARAGE_RPC_SECRET=${S.GARAGE_RPC_SECRET}`,
      `GARAGE_ADMIN_TOKEN=${S.GARAGE_ADMIN_TOKEN}`,
      "S3_ACCESS_KEY=GK0123456789abcdef01234567",
      `S3_SECRET_KEY=${S.S3_SECRET_KEY}`,
      `IMGPROXY_KEY=${S.IMGPROXY_KEY}`,
      `IMGPROXY_SALT=${S.IMGPROXY_SALT}`,
      "EMAIL_FROM=oldtool@example.test",
      "OLDTOOL_TERMINAL_IDLE_MINUTES=30",
      "OLDTOOL_VOLUME_POSTGRES=oldtool_postgres_data",
      "OLDTOOL_VOLUME_CADDY_DATA=shared_caddy_data",
      "",
    ].join("\n");
  const OLD_VOLUMES = [
    "oldtool_postgres_data",
    "oldtool-beta_valkey",
    "oldtool-beta_garage_meta",
    "oldtool-beta_garage_data",
    "shared_caddy_data",
    "oldtool-beta_caddy_config",
    "oldtool-beta_assistant_cache",
  ].join(" ");
  const UNITS = [
    "oldtool-updater@oldtool-beta.path",
    "oldtool-updater@oldtool-beta.service",
  ];

  function migrateSetup(env = oldEnv()) {
    const ctx = setup();
    const oldDir = join(ctx.opt, "oldtool-beta");
    mkdirSync(join(oldDir, "backups"), { recursive: true });
    writeFileSync(join(oldDir, ".env"), env, { mode: 0o600 });
    // The old release's compose.yaml: this one under the old name.
    writeFileSync(
      join(oldDir, "compose.yaml"),
      readFileSync(COMPOSE, "utf8")
        .replaceAll("MENARA_", "OLDTOOL_")
        .replaceAll("menara", "oldtool")
    );
    const units = join(ctx.sysroot, "etc/systemd/system");
    mkdirSync(join(units, "multi-user.target.wants"), { recursive: true });
    for (const ext of ["path", "service"]) {
      writeFileSync(join(units, `oldtool-updater@.${ext}`), "");
    }
    for (const unit of UNITS) {
      symlinkSync(
        join(units, unit.replace("@oldtool-beta", "@")),
        join(units, "multi-user.target.wants", unit)
      );
    }
    return { ctx, oldDir, dir: join(ctx.opt, "menara-beta") };
  }

  const migrate = (
    { ctx, oldDir, dir }: ReturnType<typeof migrateSetup>,
    env: Record<string, string> = {},
    extra: string[] = []
  ) =>
    install(
      ctx,
      [
        "--dry-run",
        "--version",
        "v1.4.0-beta.1",
        "--dir",
        dir,
        "--migrate-from",
        oldDir,
        "--legacy-name",
        "oldtool",
        ...extra,
      ],
      { STUB_VOLUMES: OLD_VOLUMES, ...env }
    );

  // install.sh's own functions, run alone (as the way_back test does).
  function shFunctions(names: string[], consts: string[] = []) {
    const text = readFileSync(SCRIPT, "utf8");
    const lines = consts.map(
      (c) => text.split("\n").find((l) => l.startsWith(`${c}=`)) ?? ""
    );
    const fns = names.map((n) => {
      const start = text.indexOf(`\n${n}() {`);
      expect(start, n).toBeGreaterThan(0);
      return text.slice(start, text.indexOf("\n}\n", start) + 3);
    });
    return [...lines, ...fns].join("\n");
  }

  it("translates the env keys", () => {
    const { ctx, oldDir } = migrateSetup();
    const r = spawnSync(
      "sh",
      [
        "-c",
        `${shFunctions(["migrated_env"], ["IMAGE_KEYS"])}\nmigrated_env "$1" oldtool oldtool-beta postgres acme_ops`,
        "sh",
        join(oldDir, ".env"),
      ],
      { encoding: "utf8", env: { PATH: ctx.hostBin } }
    );
    expect(r.stderr).toBe("");
    // Keys renamed, values as they were (EMAIL_FROM keeps the old name),
    // install.sh's own keys and the old volume overrides left out.
    expect(r.stdout).toBe(
      [
        "BETTER_AUTH_URL=https://beta.example.test",
        "POSTGRES_USER=postgres",
        "POSTGRES_DB=acme_ops",
        `POSTGRES_PASSWORD=${S.POSTGRES_PASSWORD}`,
        `DATABASE_URL=postgres://postgres:${S.POSTGRES_PASSWORD}@postgres:5432/acme_ops`,
        `BETTER_AUTH_SECRET=${S.BETTER_AUTH_SECRET}`,
        `SECRETS_KEY=${S.SECRETS_KEY}`,
        `GARAGE_RPC_SECRET=${S.GARAGE_RPC_SECRET}`,
        `GARAGE_ADMIN_TOKEN=${S.GARAGE_ADMIN_TOKEN}`,
        "S3_ACCESS_KEY=GK0123456789abcdef01234567",
        `S3_SECRET_KEY=${S.S3_SECRET_KEY}`,
        `IMGPROXY_KEY=${S.IMGPROXY_KEY}`,
        `IMGPROXY_SALT=${S.IMGPROXY_SALT}`,
        "EMAIL_FROM=oldtool@example.test",
        "MENARA_TERMINAL_IDLE_MINUTES=30",
        "MENARA_LEGACY_NAME=oldtool",
        "MENARA_LEGACY_INSTANCE=oldtool-beta",
        "",
      ].join("\n")
    );
  });

  it("writes the new .env's keys in a dry run, never a value", () => {
    const m = migrateSetup();
    const r = migrate(m);
    expect(r.status, r.all).toBe(0);
    const keys = r.stdout.split("\n").find((l) => l.startsWith("keys: "));
    expect(keys).toBe(
      "keys: COMPOSE_PROJECT_NAME MENARA_DIR MENARA_VERSION MENARA_IMAGE POSTGRES_IMAGE VALKEY_IMAGE GARAGE_IMAGE IMGPROXY_IMAGE CADDY_IMAGE MENARA_HTTP_PORT BETTER_AUTH_URL POSTGRES_USER POSTGRES_DB POSTGRES_PASSWORD DATABASE_URL BETTER_AUTH_SECRET SECRETS_KEY GARAGE_RPC_SECRET GARAGE_ADMIN_TOKEN S3_ACCESS_KEY S3_SECRET_KEY IMGPROXY_KEY IMGPROXY_SALT EMAIL_FROM MENARA_TERMINAL_IDLE_MINUTES MENARA_LEGACY_NAME MENARA_LEGACY_INSTANCE "
    );
    // The old stack's port stays.
    expect(r.stdout).toContain("Caddy on 127.0.0.1:8090;");
    for (const value of Object.values(S)) expect(r.all).not.toContain(value);
  });

  it("renames a database named like the legacy name", () => {
    // POSTGRES_DB unset: the old compose default (the legacy name) applied.
    const env = oldEnv({ user: "oldtool", db: null });
    const m = migrateSetup(env);
    const r = spawnSync(
      "sh",
      [
        "-c",
        `${shFunctions(["migrated_env"], ["IMAGE_KEYS"])}\nmigrated_env "$1" oldtool oldtool-beta oldtool oldtool | grep -E '^(POSTGRES_USER|POSTGRES_DB|DATABASE_URL)='`,
        "sh",
        join(m.oldDir, ".env"),
      ],
      { encoding: "utf8", env: { PATH: m.ctx.hostBin } }
    );
    expect(r.stdout).toBe(
      [
        "POSTGRES_USER=menara",
        `DATABASE_URL=postgres://menara:${S.POSTGRES_PASSWORD}@postgres:5432/menara`,
        "POSTGRES_DB=menara",
        "",
      ].join("\n")
    );

    const run = migrate(m);
    expect(run.status, run.all).toBe(0);
    const compose = `docker compose -f ${m.dir}/compose.yaml`;
    inOrder(run.stdout, [
      "==> Migrate",
      "+ docker volume create",
      `${compose} up -d --wait --wait-timeout 300 postgres`,
      // A temporary superuser renames the role the session cannot rename.
      'sh oldtool ALTER DATABASE "oldtool" RENAME TO "menara";\nCREATE ROLE "menara_rename" SUPERUSER LOGIN;',
      'sh menara_rename ALTER ROLE "oldtool" RENAME TO "menara";\n\\getenv pw POSTGRES_PASSWORD\nALTER ROLE "menara" PASSWORD :\'pw\';',
      'sh menara DROP ROLE "menara_rename";',
      "==> Start",
      `${compose} up -d --wait`,
    ]);
    expect(run.stdout).toContain("renames database oldtool to menara");
    expect(run.stdout).toContain("renames role oldtool to menara");
    expect(run.all).not.toContain(S.POSTGRES_PASSWORD);
  });

  it("leaves a database named otherwise as it is", () => {
    const r = migrate(migrateSetup());
    expect(r.status, r.all).toBe(0);
    expect(r.stdout).not.toContain("ALTER ");
    expect(r.stdout).not.toContain("renames");
  });

  it("copies every volume including volume overrides", () => {
    const m = migrateSetup();
    const r = migrate(m);
    expect(r.status, r.all).toBe(0);
    const app = image(IMAGE_NAMES.app, "1.4.0-beta.1");
    const old = `docker compose -f ${m.oldDir}/compose.yaml`;
    const copies = [
      ["oldtool_postgres_data", "postgres"],
      ["oldtool-beta_valkey", "valkey"],
      ["oldtool-beta_garage_meta", "garage_meta"],
      ["oldtool-beta_garage_data", "garage_data"],
      ["shared_caddy_data", "caddy_data"],
      ["oldtool-beta_caddy_config", "caddy_config"],
      ["oldtool-beta_assistant_cache", "assistant_cache"],
    ].flatMap(([from, suffix]) => [
      `+ docker volume create --label com.docker.compose.project=menara-beta --label com.docker.compose.volume=${suffix} menara-beta_${suffix}`,
      `+ docker run --rm --network none --user 0 --entrypoint sh -v ${from}:/from:ro -v menara-beta_${suffix}:/to ${app} -c cp -a /from/. /to/`,
    ]);
    inOrder(r.stdout, [
      "==> Install dir",
      "==> .env",
      "==> Updater",
      "+ systemctl enable --now menara-updater@menara-beta.path",
      "==> Migrate",
      `+ systemctl disable --now ${UNITS[0]}`,
      `+ systemctl disable ${UNITS[1]}`,
      `docker compose -f ${m.dir}/compose.yaml pull`,
      `+ ${old} stop app`,
      `+ ${old} down`,
      ...copies,
      `+ cp -a ${m.oldDir}/backups/. ${m.dir}/backups/`,
      "==> Start",
      `docker compose -f ${m.dir}/compose.yaml up -d --wait`,
    ]);
    // The disk check measured every old volume, read-only.
    const calls = readFileSync(m.ctx.log, "utf8");
    expect(calls).toContain("-v oldtool_postgres_data:/from/postgres:ro");
    expect(calls).toContain("-v shared_caddy_data:/from/caddy_data:ro");
    // Nothing old is removed.
    expect(r.stdout).not.toMatch(/volume rm|rm -rf|image rm/);
  });

  it("refuses when the target exists", () => {
    const m = migrateSetup();
    mkdirSync(m.dir);
    const dirExists = migrate(m);
    expect(dirExists.status).toBe(1);
    expect(dirExists.stderr).toContain(`${m.dir} already exists`);
    rmSync(m.dir, { recursive: true });
    const volumeExists = migrate(m, {
      STUB_VOLUMES: `${OLD_VOLUMES} menara-beta_valkey`,
    });
    expect(volumeExists.status).toBe(1);
    expect(volumeExists.stderr).toContain(
      "volume menara-beta_valkey already exists"
    );
    expect(volumeExists.stdout).not.toContain("==> Install dir");
  });

  it("refuses while deploys run", () => {
    const m = migrateSetup();
    const r = migrate(m, { STUB_DEPLOYS: "2" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      "deploys queued or running in the old instance: 2"
    );
    expect(r.stdout).not.toContain("==> Install dir");
    // Asked of the old stack's own postgres.
    expect(readFileSync(m.ctx.log, "utf8")).toContain(
      `docker compose -f ${m.oldDir}/compose.yaml exec -T postgres`
    );
  });

  it("refuses an old Postgres volume of another major", () => {
    const m = migrateSetup();
    // The release's postgres pin is tagged 1.4.0-beta.1: major 1.
    const r = migrate(m, { STUB_PG_DIRS: "0" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      "--migrate-from: volume oldtool_postgres_data holds Postgres 0 data, not Postgres 1 (this release's): upgrade the old stack's Postgres to 1 first, or install a release whose Postgres is 0"
    );
    expect(r.stdout).not.toContain("==> Install dir");
    const pg = image(IMAGE_NAMES.postgres, "1.4.0-beta.1");
    expect(readFileSync(m.ctx.log, "utf8")).toContain(
      `docker run --rm --network none --user 0 -v oldtool_postgres_data:/v:ro --entrypoint sh ${pg} -c`
    );
    const ok = migrate(m, { STUB_PG_DIRS: "1" });
    expect(ok.status, ok.all).toBe(0);
  });

  it("refuses an old Postgres volume with a cluster at its top", () => {
    const r = migrate(migrateSetup(), { STUB_PG_DIRS: "root 0" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      "--migrate-from: volume oldtool_postgres_data holds Postgres 0 data, not Postgres 1 (this release's)"
    );
    expect(r.stdout).not.toContain("==> Install dir");
  });

  it("refuses an old Postgres volume of a newer major, or when the probe fails", () => {
    const m = migrateSetup();
    const newer = migrate(m, { STUB_PG_DIRS: "2" });
    expect(newer.status).toBe(1);
    expect(newer.stderr).toContain(
      "--migrate-from: volume oldtool_postgres_data holds Postgres 2 data, newer than this release's Postgres 1: install a release whose Postgres is 2 or later"
    );
    const failed = migrate(m, { STUB_PG_PROBE_FAIL: "1" });
    expect(failed.status).toBe(1);
    expect(failed.stderr).toContain(
      "--migrate-from: cannot read the Postgres data directories in volume oldtool_postgres_data"
    );
    expect(failed.stdout).not.toContain("==> Install dir");
  });

  const stateful: [string, "valkey" | "garage", string, string][] = [
    ["VALKEY_IMAGE", "valkey", "8.1.4-alpine", "9.2.2-alpine"],
    ["GARAGE_IMAGE", "garage", "v2.4.0", "v2.6.1"],
  ];
  for (const [key, service, older, newer] of stateful) {
    it(`refuses an old ${key} newer than the release's`, () => {
      const env = oldEnv().replace(
        new RegExp(`^${key}=.*$`, "m"),
        `${key}=${image(IMAGE_NAMES[service], newer)}`
      );
      const m = migrateSetup(env);
      writeFileSync(
        join(m.ctx.releases, "1.4.0-beta.1", "release.json"),
        releaseJson("1.4.0-beta.1", { [service]: older })
      );
      const r = migrate(m);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(
        `--migrate-from: the old ${key} (${newer}) is newer than this release's (${older}): its data cannot go back; install a release with ${service} ${newer} or later`
      );
      expect(r.stdout).not.toContain("==> Install dir");
      // The same version is fine.
      writeFileSync(
        join(m.ctx.releases, "1.4.0-beta.1", "release.json"),
        releaseJson("1.4.0-beta.1", { [service]: newer })
      );
      const ok = migrate(m);
      expect(ok.status, ok.all).toBe(0);
    });
  }

  it("refuses while the old queues hold jobs", () => {
    const m = migrateSetup();
    const r = migrate(m, { STUB_QUEUED: "3" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      "jobs waiting or running in the old queues (oldtool-tasks oldtool-assistant): 3"
    );
    const calls = readFileSync(m.ctx.log, "utf8");
    expect(calls).toContain("oldtool-tasks oldtool-assistant");
    expect(r.stdout).not.toContain("==> Install dir");
  });

  it("refuses without free disk for the copies and a 10% margin", () => {
    const m = migrateSetup();
    const r = migrate(m, { STUB_SPACE: "10000 10500" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("not enough free disk");
    expect(r.stdout).not.toContain("==> Install dir");
    const ok = migrate(m, { STUB_SPACE: "10000 11000" });
    expect(ok.status, ok.all).toBe(0);
  });

  it("counts the old backups/ in the disk check", () => {
    const m = migrateSetup();
    // Volumes and backups together need 11000 KiB with the margin.
    const tight = migrate(m, {
      STUB_SPACE: "6000 10999",
      STUB_BACKUPS_KIB: "4000",
    });
    expect(tight.status).toBe(1);
    expect(tight.stderr).toContain("not enough free disk");
    expect(tight.stderr).toContain("4000 KiB of backups");
    expect(tight.stdout).not.toContain("==> Install dir");
    const ok = migrate(m, {
      STUB_SPACE: "6000 11000",
      STUB_BACKUPS_KIB: "4000",
    });
    expect(ok.status, ok.all).toBe(0);
  });

  it("refuses when the backups do not fit on the install dir's filesystem", () => {
    const m = migrateSetup();
    const r = migrate(m, {
      STUB_SPACE: "6000 1000000",
      STUB_BACKUPS_KIB: "4000",
      STUB_DIR_FREE: "4399",
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      `not enough free disk under ${m.ctx.opt} for the backups/ copy: it needs 4400 KiB`
    );
    expect(r.stdout).not.toContain("==> Install dir");
    const ok = migrate(m, {
      STUB_SPACE: "6000 1000000",
      STUB_BACKUPS_KIB: "4000",
      STUB_DIR_FREE: "4400",
    });
    expect(ok.status, ok.all).toBe(0);
  });

  it.each([
    ["the legacy name menara", ["--legacy-name", "menara"], /menara/],
    ["a bad legacy name", ["--legacy-name", "Old_Tool"], /--legacy-name/],
  ])("refuses %s", (_label, args, pattern) => {
    const m = migrateSetup();
    const r = migrate(m, {}, args);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(pattern);
    expect(r.stdout).not.toContain("==> Docker");
  });

  it("refuses an old dir without .env", () => {
    const m = migrateSetup();
    rmSync(join(m.oldDir, ".env"));
    const r = migrate(m);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`${m.oldDir}/.env`);
  });

  it("refuses --migrate-from without --legacy-name", () => {
    const m = migrateSetup();
    const r = install(m.ctx, [
      "--dry-run",
      "--dir",
      m.dir,
      "--migrate-from",
      m.oldDir,
    ]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("--legacy-name");
  });

  it("rolls back to the old stack", () => {
    // on_exit after a failed real run: the functions alone, with logging
    // docker and systemctl stubs.
    const m = migrateSetup();
    writeFileSync(
      join(m.ctx.bin, "systemctl"),
      `#!/bin/sh\nprintf 'systemctl %s\\n' "$*" >> "$STUB_LOG"\n`,
      { mode: 0o755 }
    );
    const vars = {
      dry_run: "0",
      changed: "1",
      work: "",
      adopt: "",
      restore: "",
      preexisting: "",
      cleanup: "",
      dir: m.dir,
      name: "menara-beta",
      old_dir: m.oldDir,
      migrate_from: m.oldDir,
      old_stopped: "1",
      old_units_off: "1",
      old_units: ` ${UNITS.join(" ")}`,
    };
    const assign = Object.entries(vars)
      .map(([k, v]) => `${k}='${v}'`)
      .join("; ");
    const r = spawnSync(
      "sh",
      [
        "-c",
        `${shFunctions(["run", "compose", "roll_back", "way_back", "on_exit"])}\n${assign}; mkdir -p '${m.dir}'; : > '${m.dir}/compose.yaml'; (exit 1); on_exit`,
      ],
      {
        encoding: "utf8",
        env: { PATH: `${m.ctx.bin}:${m.ctx.hostBin}`, STUB_LOG: m.ctx.log },
      }
    );
    const calls = readFileSync(m.ctx.log, "utf8");
    inOrder(calls, [
      `docker compose -f ${m.dir}/compose.yaml down`,
      "systemctl disable --now menara-updater@menara-beta.path menara-updater@menara-beta.service",
      "systemctl enable --now oldtool-updater@oldtool-beta.path",
      "systemctl enable oldtool-updater@oldtool-beta.service",
      `docker compose -f ${m.oldDir}/compose.yaml up -d`,
    ]);
    // `enable --now` on the service would run the old updater at once.
    expect(calls).not.toContain(
      "enable --now oldtool-updater@oldtool-beta.service"
    );
    expect(calls).not.toMatch(/volume rm|down -v|rm -rf/);
    expect(r.stderr).toContain("The old stack was started again");
  });

  it("re-enables the old updater, and starts the old stack only when this run stopped it", () => {
    // Failed after the updater was disabled, before the old stack stopped.
    const m = migrateSetup();
    writeFileSync(
      join(m.ctx.bin, "systemctl"),
      `#!/bin/sh\nprintf 'systemctl %s\\n' "$*" >> "$STUB_LOG"\n`,
      { mode: 0o755 }
    );
    const r = spawnSync(
      "sh",
      [
        "-c",
        `${shFunctions(["run", "compose", "roll_back"])}\ndry_run=0; dir='${m.dir}'; name=menara-beta; old_dir='${m.oldDir}'; old_stopped=0; old_units_off=1; old_units=' ${UNITS.join(" ")}'; roll_back`,
      ],
      {
        encoding: "utf8",
        env: { PATH: `${m.ctx.bin}:${m.ctx.hostBin}`, STUB_LOG: m.ctx.log },
      }
    );
    expect(r.status).toBe(0);
    const calls = readFileSync(m.ctx.log, "utf8");
    inOrder(calls, [
      "systemctl enable --now oldtool-updater@oldtool-beta.path",
      "systemctl enable oldtool-updater@oldtool-beta.service",
    ]);
    expect(calls).not.toContain(`${m.oldDir}/compose.yaml up`);
  });

  it("disables the old updater before pulling", () => {
    const m = migrateSetup();
    const r = migrate(m);
    expect(r.status, r.all).toBe(0);
    inOrder(r.stdout, [
      "==> Migrate",
      // --now on the .path only: a running update is never cut short.
      "+ systemctl disable --now oldtool-updater@oldtool-beta.path",
      "+ systemctl disable oldtool-updater@oldtool-beta.service",
      `+ docker compose -f ${m.dir}/compose.yaml pull`,
      `+ docker compose -f ${m.oldDir}/compose.yaml stop app`,
    ]);
    expect(r.stdout).not.toContain(
      "disable --now oldtool-updater@oldtool-beta.service"
    );
  });

  // The old updater's service as systemd reports it: a oneshot running
  // update.sh is "activating" (is-active exits 3, as for inactive).
  const systemctlStub = (bin: string, body: string) =>
    writeFileSync(
      join(bin, "systemctl"),
      `#!/bin/sh\n[ "$1" = is-active ] || exit 0\n${body}\n`,
      { mode: 0o755 }
    );

  it("refuses when the old updater turns activating after preflight", () => {
    // Activating from the 3rd question on: past the preflight and the check
    // after disabling the updater, so the check after `stop app` refuses.
    const m = migrateSetup();
    const count = join(m.ctx.root, "is-active.count");
    systemctlStub(
      m.ctx.bin,
      `n=$(($(cat "${count}" 2>/dev/null || echo 0) + 1))\necho "$n" > "${count}"\nif [ "$n" -ge 3 ]; then echo activating; exit 3; fi\necho inactive\nexit 3`
    );
    const r = migrate(m);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      "the old updater oldtool-updater@oldtool-beta.service is activating"
    );
    inOrder(r.stdout, ["==> Migrate", "stop app"]);
    expect(r.stdout).not.toContain(" down");
  });

  describe("old_updater_idle", () => {
    function idle(m: ReturnType<typeof migrateSetup>) {
      return spawnSync(
        "sh",
        [
          "-c",
          `${shFunctions(["die", "old_updater_idle"])}\nold_dir='${m.oldDir}'; legacy=oldtool; old_instance=oldtool-beta; old_updater_idle`,
        ],
        {
          encoding: "utf8",
          env: { PATH: `${m.ctx.bin}:${m.ctx.hostBin}` },
        }
      );
    }

    it.each([
      ["inactive", "echo inactive; exit 3", 0],
      ["failed", "echo failed; exit 3", 0],
      ["activating", "echo activating; exit 3", 1],
      ["deactivating", "echo deactivating; exit 3", 1],
      ["active", "echo active", 1],
      ["unknown (no answer)", "exit 1", 1],
    ])("answers for a %s updater service", (_state, body, status) => {
      const m = migrateSetup();
      systemctlStub(m.ctx.bin, body);
      const r = idle(m);
      expect(r.status, r.stderr).toBe(status);
      if (status)
        expect(r.stderr).toContain("oldtool-updater@oldtool-beta.service is");
    });

    it("refuses when an update request appears after preflight", () => {
      // The .path unit is off by then, and PathChanged never fires for a
      // file already there: the message says how to apply it.
      const m = migrateSetup();
      systemctlStub(m.ctx.bin, "echo inactive; exit 3");
      const updates = join(m.oldDir, "updates");
      mkdirSync(updates);
      expect(idle(m).status).toBe(0);
      writeFileSync(join(updates, "request.json"), "{}");
      const requested = idle(m);
      expect(requested.status).toBe(1);
      expect(requested.stderr).toContain("an update requested");
      expect(requested.stderr).toContain(
        "systemctl start oldtool-updater@oldtool-beta.service"
      );
      rmSync(join(updates, "request.json"));
      writeFileSync(
        join(updates, "status.json"),
        '{"state":"running","code":null,"version":"0.7.9"}'
      );
      const running = idle(m);
      expect(running.status).toBe(1);
      expect(running.stderr).toContain("an update running");
    });
  });

  it.each([
    ["on", "t", "auto-update is on in the old instance"],
    ["unreadable", "", "cannot read the old instance's auto-update setting"],
  ])("refuses when auto-update is %s", (_label, value, message) => {
    const m = migrateSetup();
    const r = migrate(m, { STUB_AUTO_UPDATE: value });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(message);
    expect(r.stdout).not.toContain("==> Install dir");
    expect(readFileSync(m.ctx.log, "utf8")).toContain(
      "SELECT auto_update FROM instance_settings WHERE id = 1"
    );
  });
});

describe("install.sh --cleanup-legacy --dry-run", () => {
  const OLD_ENV_CLEANUP = [
    "COMPOSE_PROJECT_NAME=oldtool-beta",
    "OLDTOOL_VOLUME_POSTGRES=oldtool_postgres_data",
    "OLDTOOL_VOLUME_CADDY_DATA=shared_caddy_data",
    "",
  ].join("\n");

  function cleanupSetup() {
    const ctx = setup();
    const oldDir = join(ctx.opt, "oldtool-beta");
    mkdirSync(oldDir);
    writeFileSync(join(oldDir, ".env"), OLD_ENV_CLEANUP, { mode: 0o600 });
    writeFileSync(join(oldDir, "compose.yaml"), "services: {}\n");
    const units = join(ctx.sysroot, "etc/systemd/system");
    mkdirSync(join(units, "multi-user.target.wants"), { recursive: true });
    for (const ext of ["path", "service"]) {
      writeFileSync(join(units, `oldtool-updater@.${ext}`), "");
    }
    return { ctx, oldDir, units };
  }

  const ENV = {
    STUB_VOLUMES:
      "oldtool_postgres_data oldtool-beta_valkey oldtool-beta_garage_data shared_caddy_data menara-beta_postgres menara-beta_valkey",
    STUB_IMAGES: [
      "ghcr.io/romikusumabakti/oldtool <none> sha256:aaaa",
      "ghcr.io/romikusumabakti/oldtool 0.7.9 sha256:bbbb",
      "ghcr.io/romikusumabakti/menara <none> sha256:cccc",
      "docker.io/library/postgres <none> sha256:dddd",
      "registry.example.test/oldtoolkit <none> sha256:eeee",
    ].join("\n"),
  };

  const cleanup = (
    { ctx, oldDir }: ReturnType<typeof cleanupSetup>,
    env: Record<string, string> = {},
    extra: string[] = []
  ) =>
    install(
      ctx,
      [
        "--dry-run",
        "--cleanup-legacy",
        oldDir,
        "--legacy-name",
        "oldtool",
        ...extra,
      ],
      { ...ENV, ...env }
    );

  it("cleanup removes only legacy-named objects", () => {
    const c = cleanupSetup();
    const r = cleanup(c, {}, ["--yes"]);
    expect(r.status, r.all).toBe(0);
    inOrder(r.stdout, [
      `+ docker compose -f ${c.oldDir}/compose.yaml down`,
      "+ docker volume rm oldtool_postgres_data",
      "+ docker volume rm oldtool-beta_valkey",
      "+ docker volume rm oldtool-beta_garage_data",
      "+ docker image rm sha256:aaaa",
      "+ docker image rm ghcr.io/romikusumabakti/oldtool:0.7.9",
      "+ systemctl disable --now oldtool-updater@oldtool-beta.path oldtool-updater@oldtool-beta.service",
      `+ rm -f ${c.units.replace(c.ctx.sysroot, "")}/oldtool-updater@.path ${c.units.replace(c.ctx.sysroot, "")}/oldtool-updater@.service`,
      "+ systemctl daemon-reload",
      `+ rm -rf ${c.oldDir}`,
    ]);
    // Not named after the legacy product: kept, and said so.
    expect(r.stdout).toContain("keeps volume shared_caddy_data");
    expect(r.stdout).not.toMatch(
      /rm .*(menara|shared_caddy_data|cccc|dddd|eeee|postgres <)/
    );
    expect(r.stdout).not.toContain("menara-beta_");
  });

  it("keeps the unit templates while another old instance uses them", () => {
    const c = cleanupSetup();
    symlinkSync(
      join(c.units, "oldtool-updater@.path"),
      join(c.units, "multi-user.target.wants", "oldtool-updater@oldtool.path")
    );
    const r = cleanup(c, {}, ["--yes"]);
    expect(r.status, r.all).toBe(0);
    expect(r.stdout).toContain(
      "+ systemctl disable --now oldtool-updater@oldtool-beta.path"
    );
    expect(r.stdout).not.toContain("oldtool-updater@.path ");
  });

  it("refuses cleanup while the old stack runs", () => {
    const c = cleanupSetup();
    const r = cleanup(c, { STUB_OLD_RUNNING: "1" }, ["--yes"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("the old stack oldtool-beta is running");
    expect(r.stdout).not.toContain("+ ");
    expect(readFileSync(c.ctx.log, "utf8")).toContain(
      "docker ps -q --filter label=com.docker.compose.project=oldtool-beta"
    );
  });

  it("asks before removing anything in a real run", () => {
    const c = cleanupSetup();
    const r = cleanup(c);
    expect(r.status, r.all).toBe(0);
    expect(r.stdout).toContain(
      "a real run asks you to type yes (or pass --yes)"
    );
  });

  it("refuses the legacy name menara", () => {
    const c = cleanupSetup();
    const r = install(c.ctx, [
      "--dry-run",
      "--cleanup-legacy",
      c.oldDir,
      "--legacy-name",
      "menara",
    ]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("--legacy-name");
  });
});

describe("install.sh --restore --dry-run", () => {
  const KEY = Buffer.alloc(32, 9).toString("base64");
  const NAME = "2026-11-08T023000.000Z-a1b2c3-1.2.0";
  const HOST = ["--hostname", "app.example.test"];

  it("installs the backup's version and restores the copied folder before up", () => {
    const ctx = setup();
    const { backup, keyFile } = writeBackup(ctx, "1.2.0", KEY);
    const r = install(ctx, [
      "--dry-run",
      "--dir",
      ctx.dir,
      ...HOST,
      "--restore",
      backup,
      "--secrets-key-file",
      keyFile,
    ]);
    expect(r.status, r.all).toBe(0);
    expect(r.stdout).toContain("menara 1.2.0 (stable)");
    inOrder(r.stdout, [
      "==> .env",
      "==> Updater",
      "==> Restore",
      `+ cp -R ${backup} ${ctx.dir}/backups/menara/${NAME}`,
      "up -d --wait --wait-timeout 300 postgres valkey garage",
      "run --rm migrate",
      `run --rm --no-deps app menara restore local:menara/${NAME}/`,
      "==> Start",
      "up -d --wait",
      "https://app.example.test",
    ]);
    expect(r.all).not.toContain(KEY);
  });

  it("treats a bare relative path as a folder on this host", () => {
    const ctx = setup();
    const { keyFile } = writeBackup(ctx, "1.2.0", KEY);
    const r = install(
      ctx,
      [
        "--dry-run",
        "--dir",
        ctx.dir,
        ...HOST,
        "--restore",
        NAME,
        "--secrets-key-file",
        keyFile,
      ],
      {},
      { cwd: ctx.root }
    );
    expect(r.status, r.all).toBe(0);
    expect(r.stdout).toContain(
      `+ cp -R ${NAME} ${ctx.dir}/backups/menara/${NAME}`
    );
  });

  describe("from s3://", () => {
    const S3_KEY = `menara-backups/menara/${NAME}/`;

    function s3Setup(mode = 0o600) {
      const ctx = setup();
      const { backup, keyFile } = writeBackup(ctx, "1.2.0", KEY);
      mkdirSync(join(ctx.root, "s3", S3_KEY), { recursive: true });
      copyFileSync(
        join(backup, "manifest.json"),
        join(ctx.root, "s3", S3_KEY, "manifest.json")
      );
      const s3Env = join(ctx.root, "restore-s3.env");
      writeFileSync(
        s3Env,
        [
          "MENARA_RESTORE_S3_ENDPOINT=https://r2.example.test",
          "MENARA_RESTORE_S3_REGION=auto",
          "MENARA_RESTORE_S3_BUCKET=menara-dr",
          "MENARA_RESTORE_S3_ACCESS_KEY_ID=AKIDRESTORE",
          `MENARA_RESTORE_S3_SECRET_ACCESS_KEY=${S3_SECRET}`,
          "MENARA_RESTORE_S3_FORCE_PATH_STYLE=true",
          "",
        ].join("\n"),
        { mode }
      );
      chmodSync(s3Env, mode);
      return { ctx, keyFile, s3Env };
    }

    it("pins the version from the manifest in the bucket and restores with the keys in the env only", () => {
      const { ctx, keyFile, s3Env } = s3Setup();
      const r = install(ctx, [
        "--dry-run",
        "--dir",
        ctx.dir,
        ...HOST,
        "--restore",
        `s3://${S3_KEY}`,
        "--s3-env-file",
        s3Env,
        "--secrets-key-file",
        keyFile,
      ]);
      expect(r.status, r.all).toBe(0);
      expect(r.stdout).toContain("menara 1.2.0 (stable)");
      inOrder(r.stdout, [
        "==> Restore",
        "up -d --wait --wait-timeout 300 postgres valkey garage",
        "run --rm migrate",
        `run --rm --no-deps -e MENARA_RESTORE_S3_ENDPOINT -e MENARA_RESTORE_S3_REGION -e MENARA_RESTORE_S3_BUCKET -e MENARA_RESTORE_S3_ACCESS_KEY_ID -e MENARA_RESTORE_S3_SECRET_ACCESS_KEY -e MENARA_RESTORE_S3_FORCE_PATH_STYLE app menara restore ${S3_KEY}`,
        "==> Start",
      ]);
      const calls = readFileSync(ctx.log, "utf8");
      expect(calls).toContain(
        `curl https://r2.example.test/menara-dr/${S3_KEY}manifest.json`
      );
      expect(calls).toContain("--aws-sigv4 aws:amz:auto:s3");
      expect(`${r.all}${calls}`).not.toContain(S3_SECRET);
      expect(r.all).not.toContain("AKIDRESTORE");
    });

    it("refuses an s3:// restore without --s3-env-file", () => {
      const { ctx, keyFile } = s3Setup();
      const r = install(ctx, [
        "--dry-run",
        "--dir",
        ctx.dir,
        ...HOST,
        "--restore",
        `s3://${S3_KEY}`,
        "--secrets-key-file",
        keyFile,
      ]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("--s3-env-file");
    });

    it("refuses an --s3-env-file readable by others", () => {
      const { ctx, keyFile, s3Env } = s3Setup(0o644);
      const r = install(ctx, [
        "--dry-run",
        "--dir",
        ctx.dir,
        ...HOST,
        "--restore",
        `s3://${S3_KEY}`,
        "--s3-env-file",
        s3Env,
        "--secrets-key-file",
        keyFile,
      ]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("0600");
    });

    it("refuses when the manifest is not in the bucket", () => {
      const { ctx, keyFile, s3Env } = s3Setup();
      const r = install(ctx, [
        "--dry-run",
        "--dir",
        ctx.dir,
        ...HOST,
        "--restore",
        "s3://menara-backups/menara/missing/",
        "--s3-env-file",
        s3Env,
        "--secrets-key-file",
        keyFile,
      ]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(
        "cannot download menara-backups/menara/missing/manifest.json"
      );
      expect(r.stderr).toContain("key prefix");
      expect(r.stderr).toContain("restoreArg");
    });

    it("names the key prefix when the s3 key is malformed", () => {
      const { ctx, keyFile, s3Env } = s3Setup();
      const r = install(ctx, [
        "--dry-run",
        "--dir",
        ctx.dir,
        ...HOST,
        "--restore",
        "s3://bad key/",
        "--s3-env-file",
        s3Env,
        "--secrets-key-file",
        keyFile,
      ]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("key prefix");
      expect(r.stderr).toContain("restoreArg");
    });
  });

  it("refuses a restore over an existing <name>_postgres volume", () => {
    const ctx = setup();
    const { backup, keyFile } = writeBackup(ctx, "1.2.0", KEY);
    const r = install(
      ctx,
      [
        "--dry-run",
        "--dir",
        ctx.dir,
        ...HOST,
        "--restore",
        backup,
        "--secrets-key-file",
        keyFile,
      ],
      { STUB_VOLUMES: "menara_postgres" }
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("volume menara_postgres already exists");
    expect(r.stdout).not.toContain("==> Restore");
  });

  it("refuses a restore without --hostname", () => {
    const ctx = setup();
    const { backup, keyFile } = writeBackup(ctx, "1.2.0", KEY);
    const r = install(ctx, [
      "--dry-run",
      "--dir",
      ctx.dir,
      "--restore",
      backup,
      "--secrets-key-file",
      keyFile,
    ]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("--hostname");
  });

  it("refuses a key that does not match the backup's fingerprint", () => {
    const ctx = setup();
    const { backup } = writeBackup(ctx, "1.2.0", KEY);
    const other = join(ctx.root, "other-key");
    writeFileSync(other, Buffer.alloc(32, 1).toString("base64"));
    const r = install(ctx, [
      "--dry-run",
      "--dir",
      ctx.dir,
      ...HOST,
      "--restore",
      backup,
      "--secrets-key-file",
      other,
    ]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("fingerprint");
  });

  it("refuses a restore without the SECRETS_KEY file", () => {
    const ctx = setup();
    const { backup } = writeBackup(ctx, "1.2.0", KEY);
    const r = install(ctx, [
      "--dry-run",
      "--dir",
      ctx.dir,
      ...HOST,
      "--restore",
      backup,
    ]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("--secrets-key-file");
  });

  it("refuses a --version other than the backup's", () => {
    const ctx = setup();
    const { backup, keyFile } = writeBackup(ctx, "1.2.0", KEY);
    const r = install(ctx, [
      "--dry-run",
      "--dir",
      ctx.dir,
      ...HOST,
      "--version",
      "v1.3.0",
      "--restore",
      backup,
      "--secrets-key-file",
      keyFile,
    ]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("1.2.0");
  });
});

describe("product compose", () => {
  const composeAvailable =
    spawnSync("docker", ["compose", "version"], { encoding: "utf8" }).status ===
    0;

  it("is valid with env.example and keeps the product rules", (ctx) => {
    if (!composeAvailable) {
      console.warn("docker compose not found; skipping the compose check");
      ctx.skip();
    }
    const r = spawnSync(
      "docker",
      [
        "compose",
        "-f",
        COMPOSE,
        "--env-file",
        ENV_EXAMPLE,
        "config",
        "--format",
        "json",
      ],
      { encoding: "utf8" }
    );
    expect(r.status, r.stderr).toBe(0);
    const config = JSON.parse(r.stdout) as {
      name: string;
      services: Record<
        string,
        {
          image: string;
          build?: unknown;
          container_name?: string;
          ports?: { host_ip: string; published: string; target: number }[];
          environment?: Record<string, string>;
          volumes?: { type: string; source: string; target: string }[];
          depends_on?: Record<string, { condition: string }>;
        }
      >;
      volumes: Record<string, { name: string }>;
    };
    expect(Object.keys(config.services).sort()).toEqual(
      [
        "app",
        "caddy",
        "garage",
        "imgproxy",
        "migrate",
        "postgres",
        "terminal",
        "valkey",
      ].sort()
    );
    for (const [name, s] of Object.entries(config.services)) {
      expect(s.build, name).toBeUndefined();
      expect(s.container_name, name).toBeUndefined();
      expect(s.image, name).toMatch(/@sha256:[a-f0-9]{64}$/);
      expect(s.environment?.MENARA_VERSION, name).toBeUndefined();
      if (name !== "caddy") expect(s.ports, name).toBeUndefined();
    }
    expect(config.services.caddy?.ports).toEqual([
      expect.objectContaining({
        host_ip: "127.0.0.1",
        published: "8080",
        target: 80,
      }),
    ]);
    const app = config.services.app;
    expect(app?.depends_on?.migrate?.condition).toBe(
      "service_completed_successfully"
    );
    expect(app?.environment?.COMPOSE_PROJECT_NAME).toBe("menara");
    // Instance settings the app reads from its own environment.
    for (const key of [
      "BRAND",
      "ACCESS_DEFAULT_POLICY_NAME",
      "MENARA_LEGACY_NAME",
      "MENARA_LEGACY_INSTANCE",
    ]) {
      expect(app?.environment, key).toHaveProperty(key);
    }
    expect(app?.volumes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "bind",
          source: "/opt/menara/updates",
          target: "/var/lib/menara/updates",
        }),
        expect.objectContaining({
          type: "bind",
          source: "/opt/menara/backups",
          target: "/var/lib/menara/backups",
        }),
      ])
    );
    expect(config.services.terminal?.image).toBe(app?.image);
    expect(config.services.migrate?.image).toBe(app?.image);
    expect(config.volumes.postgres?.name).toBe("menara_postgres");
    expect(config.volumes.garage_data?.name).toBe("menara_garage_data");
  });

  it("names the volumes from MENARA_VOLUME_* when adopted", (ctx) => {
    if (!composeAvailable) {
      console.warn("docker compose not found; skipping the compose check");
      ctx.skip();
    }
    const r = spawnSync(
      "docker",
      [
        "compose",
        "-f",
        COMPOSE,
        "--env-file",
        ENV_EXAMPLE,
        "config",
        "--format",
        "json",
      ],
      {
        encoding: "utf8",
        env: {
          ...process.env,
          MENARA_VOLUME_POSTGRES: "menara_postgres_data",
          COMPOSE_PROJECT_NAME: "beta",
        },
      }
    );
    expect(r.status, r.stderr).toBe(0);
    const config = JSON.parse(r.stdout) as {
      volumes: Record<string, { name: string }>;
    };
    expect(config.volumes.postgres?.name).toBe("menara_postgres_data");
    expect(config.volumes.valkey?.name).toBe("beta_valkey");
  });
});

describe("install.sh way_back", () => {
  // way_back only runs after a real (root) run changed the host; here the
  // function runs on its own with the variables main() sets.
  function wayBack(vars: Record<string, string>) {
    const text = readFileSync(SCRIPT, "utf8");
    const start = text.indexOf("\nway_back() {");
    const fn = text.slice(start, text.indexOf("\n}\n", start) + 3);
    const assign = Object.entries(vars)
      .map(([k, v]) => `${k}='${v}'`)
      .join("; ");
    return spawnSync("sh", ["-c", `${fn}\n${assign}; way_back`], {
      encoding: "utf8",
    }).stderr;
  }

  it("suggests down -v only when every volume is one this run created", () => {
    const fresh = wayBack({
      adopt: "",
      preexisting: "",
      dir: "/opt/menara",
      name: "menara",
    });
    expect(fresh).toContain("down -v");

    const leftover = wayBack({
      adopt: "",
      preexisting: " menara_caddy_data menara_valkey",
      dir: "/opt/menara",
      name: "menara",
    });
    expect(leftover).not.toContain("down -v");
    expect(leftover).toContain("menara_caddy_data menara_valkey");

    const adopted = wayBack({
      adopt: "/srv/old/.env",
      preexisting: "",
      dir: "/opt/menara",
      name: "menara",
    });
    expect(adopted).not.toContain("down -v");
  });
});

describe("updater units", () => {
  const unit = (name: string) =>
    readFileSync(join(REPO, "ops/install", name), "utf8");

  it("runs the instance's own update.sh, also once at boot", () => {
    const service = unit("menara-updater@.service");
    expect(service).toContain("ExecStart=/opt/%i/.updater/update.sh /opt/%i");
    expect(service).toMatch(/\[Install\]\nWantedBy=multi-user\.target/);
    expect(service).toContain("TimeoutStartSec=1h");
    expect(service).toContain("TimeoutStopSec=5min");
    const path = unit("menara-updater@.path");
    expect(path).toContain("PathChanged=/opt/%i/updates/request.json");
    expect(path).not.toMatch(/^PathExists=/m);
  });
});

describe("install.sh on another systemd distribution (Rocky Linux 9)", () => {
  // Docker Engine and Compose come from Docker's own packages there; the
  // installer only checks them, and never calls dpkg or apt.
  function rocky({ docker = true }: { docker?: boolean } = {}) {
    const ctx = setup({ docker });
    writeFileSync(
      join(ctx.sysroot, "etc/os-release"),
      'NAME="Rocky Linux"\nVERSION="9.8 (Blue Onyx)"\nID="rocky"\nID_LIKE="rhel centos fedora"\nVERSION_ID="9.8"\nPLATFORM_ID="platform:el9"\n'
    );
    // Logged, so a call shows; a Rocky host has neither tool.
    for (const tool of ["dpkg", "dpkg-query", "apt-get"]) {
      writeFileSync(
        join(ctx.bin, tool),
        `#!/bin/sh\nprintf '${tool} %s\\n' "$*" >> "$STUB_LOG"\nexit 127\n`,
        { mode: 0o755 }
      );
    }
    return ctx;
  }
  const args = (ctx: Ctx) => [
    "--dry-run",
    "--version",
    "v1.2.0",
    "--dir",
    ctx.dir,
  ];
  const noApt = (ctx: Ctx, stdout: string) => {
    expect(readFileSync(ctx.log, "utf8")).not.toMatch(/^(dpkg|apt-get)/m);
    expect(stdout).not.toContain("apt-get");
  };

  it("proceeds with Docker and Compose 5.1.4 already installed", () => {
    const ctx = rocky();
    const r = install(ctx, args(ctx), { STUB_COMPOSE_VERSION: "5.1.4" });
    expect(r.status, r.all).toBe(0);
    expect(r.stdout).not.toContain("a real run would stop here");
    inOrder(r.stdout, [
      "==> Docker",
      "found: Docker Compose version v5.1.4",
      "==> Install dir",
      "==> Start",
    ]);
    noApt(ctx, r.stdout);
  });

  it("asks for Docker from Docker's docs when it is missing", () => {
    const ctx = rocky({ docker: false });
    const r = install(ctx, args(ctx));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      "Docker Engine with the Compose v2 plugin (2.23.1 or later) is required"
    );
    expect(r.stderr).toContain("for rocky");
    expect(r.stderr).toContain("https://docs.docker.com/engine/install/");
    expect(r.stdout).not.toContain("==> Install dir");
    noApt(ctx, r.stdout);
  });

  it("refuses Docker Compose 2.20", () => {
    const ctx = rocky();
    const r = install(ctx, args(ctx), { STUB_COMPOSE_VERSION: "2.20.3" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Docker Compose 2.20.3 is too old");
    expect(r.stdout).not.toContain("==> Install dir");
    noApt(ctx, r.stdout);
  });

  const stops = (stdout: string, problem: string) =>
    expect(stdout).toContain(`dry run: a real run would stop here: ${problem}`);
  const SELINUX = "SELinux is enforcing on this host";

  it("refuses SELinux in enforcing mode, and runs when it is permissive or disabled", () => {
    const ctx = rocky();
    const getenforce = join(ctx.bin, "getenforce");
    writeFileSync(getenforce, "#!/bin/sh\necho Enforcing\n", { mode: 0o755 });
    const r = install(ctx, args(ctx), { STUB_COMPOSE_VERSION: "5.1.4" });
    expect(r.status, r.all).toBe(0);
    stops(r.stdout, SELINUX);
    for (const mode of ["Permissive", "Disabled"]) {
      writeFileSync(getenforce, `#!/bin/sh\necho ${mode}\n`, { mode: 0o755 });
      const ok = install(ctx, args(ctx), { STUB_COMPOSE_VERSION: "5.1.4" });
      expect(ok.status, ok.all).toBe(0);
      expect(ok.stdout).not.toContain("a real run would stop here");
    }
  });

  it("reads selinuxfs without getenforce, or when getenforce fails", () => {
    const ctx = rocky();
    // No getenforce and no selinuxfs: SELinux is off.
    const off = install(ctx, args(ctx), { STUB_COMPOSE_VERSION: "5.1.4" });
    expect(off.status, off.all).toBe(0);
    expect(off.stdout).not.toContain(SELINUX);
    const selinuxfs = join(ctx.sysroot, "sys/fs/selinux");
    mkdirSync(selinuxfs, { recursive: true });
    writeFileSync(join(selinuxfs, "enforce"), "1");
    const absent = install(ctx, args(ctx), { STUB_COMPOSE_VERSION: "5.1.4" });
    stops(absent.stdout, SELINUX);
    writeFileSync(join(ctx.bin, "getenforce"), "#!/bin/sh\nexit 1\n", {
      mode: 0o755,
    });
    const failing = install(ctx, args(ctx), { STUB_COMPOSE_VERSION: "5.1.4" });
    stops(failing.stdout, SELINUX);
    writeFileSync(join(selinuxfs, "enforce"), "0");
    const permissive = install(ctx, args(ctx), {
      STUB_COMPOSE_VERSION: "5.1.4",
    });
    expect(permissive.stdout).not.toContain(SELINUX);
  });

  it("stops when the Docker Engine daemon is not running", () => {
    const ctx = rocky();
    const r = install(ctx, args(ctx), {
      STUB_COMPOSE_VERSION: "5.1.4",
      STUB_DOCKER_INFO_FAIL: "1",
    });
    expect(r.status, r.all).toBe(0);
    stops(
      r.stdout,
      "the Docker Engine daemon is not running: start docker.service"
    );
  });

  it.each(["rocky", "ubuntu"])("refuses Podman posing as docker (%s)", (id) => {
    const ctx = id === "rocky" ? rocky() : setup();
    const r = install(ctx, args(ctx), { STUB_DOCKER_PODMAN: "1" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      "Docker Engine is required, podman is not supported"
    );
    expect(r.stdout).not.toContain("==> Install dir");
  });

  it("accepts Docker Engine on a host whose name says podman", () => {
    const ctx = rocky();
    const r = install(ctx, args(ctx), { STUB_DOCKER_INFO_NAME: "podman-box" });
    expect(r.status, r.all).toBe(0);
    expect(r.stdout).not.toContain("a real run would stop here");
  });

  it.each([
    ["Fedora", "ID=fedora\nVERSION_ID=43\n"],
    ["an unknown distribution", "ID=someos\n"],
    ["a host without os-release", null],
  ])("passes the host checks on %s with Docker installed", (_, osRelease) => {
    const ctx = rocky();
    const file = join(ctx.sysroot, "etc/os-release");
    if (osRelease === null) rmSync(file);
    else writeFileSync(file, osRelease);
    const r = install(ctx, args(ctx));
    expect(r.status, r.all).toBe(0);
    expect(r.stdout).not.toContain("a real run would stop here");
    inOrder(r.stdout, ["==> Docker", "found: Docker Compose", "==> Start"]);
    noApt(ctx, r.stdout);
  });
});

describe("install.sh on Debian", () => {
  function debian({ docker = true }: { docker?: boolean } = {}) {
    const ctx = setup({ docker });
    writeFileSync(
      join(ctx.sysroot, "etc/os-release"),
      'ID=debian\nVERSION_ID="12"\nVERSION_CODENAME=bookworm\n'
    );
    return ctx;
  }
  const args = (ctx: Ctx) => [
    "--dry-run",
    "--version",
    "v1.2.0",
    "--dir",
    ctx.dir,
  ];

  it("installs Docker from Docker's Debian repository when it is missing", () => {
    const ctx = debian({ docker: false });
    const r = install(ctx, args(ctx));
    expect(r.status, r.all).toBe(0);
    expect(r.stdout).not.toContain("a real run would stop here");
    expect(r.stdout).toContain("https://download.docker.com/linux/debian/gpg");
    expect(r.stdout).toContain("apt-get install -y docker-ce docker-ce-cli");
  });

  it("refuses to put docker-ce over the distribution's docker.io", () => {
    const ctx = debian({ docker: false });
    writeFileSync(
      join(ctx.bin, "dpkg-query"),
      '#!/bin/sh\ncase "$*" in *docker.io*) printf "install ok installed" ;; *) exit 1 ;; esac\n',
      { mode: 0o755 }
    );
    const r = install(ctx, args(ctx));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("docker.io package is installed");
    expect(r.stdout).not.toContain("apt-get install");
  });
});

describe("lint", () => {
  it("install.sh is shellcheck clean", (ctx) => {
    if (!lintToolAvailable("shellcheck")) {
      console.warn("shellcheck not found; skipping the lint of install.sh");
      ctx.skip();
    }
    const r = spawnSync("shellcheck", ["-s", "sh", SCRIPT], {
      encoding: "utf8",
    });
    expect(r.status, r.stdout).toBe(0);
  });

  it("the workflows pass actionlint", (ctx) => {
    if (!lintToolAvailable("actionlint")) {
      console.warn("actionlint not found; skipping the lint of the workflows");
      ctx.skip();
    }
    // Every file in .github/workflows, with the local actions they use.
    const r = spawnSync("actionlint", [], { cwd: REPO, encoding: "utf8" });
    expect(r.status, r.stdout).toBe(0);
  });

  it("install.sh, update.sh and release-manifest.ts share IMAGE_RE, IMAGE_KEYS and the release/health checks", async () => {
    const install = readFileSync(SCRIPT, "utf8");
    const update = readFileSync(join(REPO, "ops/install/update.sh"), "utf8");
    const line = (text: string, name: string) =>
      text.split("\n").find((l) => l.startsWith(`${name}=`));
    for (const name of ["VERSION_RE", "IMAGE_RE", "IMAGE_KEYS"]) {
      expect(line(install, name), name).toBeDefined();
      expect(line(install, name), name).toBe(line(update, name));
    }
    const fn = (text: string, name: string) => {
      const start = text.indexOf(`\n${name}() {`);
      return text.slice(start, text.indexOf("\n}\n", start) + 3);
    };
    for (const name of [
      "healthy",
      "one_line_json",
      "json_str",
      "pin_tag",
      "tag_version",
      "tag_cmp",
      "pg_major",
    ]) {
      expect(fn(install, name).length, name).toBeGreaterThan(20);
      expect(fn(install, name), name).toBe(fn(update, name));
    }
    const manifest = await import("@/scripts/release-manifest");
    const shRe = line(update, "IMAGE_RE")?.replace(/^IMAGE_RE='|'$/g, "");
    expect(manifest.IMAGE_RE.source).toBe(`^${shRe}$`);
    const shKeys = line(update, "IMAGE_KEYS")
      ?.replace(/^IMAGE_KEYS='|'$/g, "")
      .split(" ")
      .map((pair) => pair.split(":")[1]);
    expect([...manifest.IMAGE_KEYS]).toEqual(shKeys);
  });

  it("install.sh checks the queues lib/queue.ts and lib/assistant/queue.ts name", () => {
    const install = readFileSync(SCRIPT, "utf8");
    const suffixes = install
      .split("\n")
      .find((l) => l.startsWith("LEGACY_QUEUES="))
      ?.replace(/^LEGACY_QUEUES='|'$/g, "")
      .split(" ");
    const queue = (file: string, name: string) =>
      readFileSync(join(REPO, file), "utf8").match(
        new RegExp(`export const ${name} = "([^"]+)"`)
      )?.[1];
    expect(suffixes?.map((s) => `menara-${s}`)).toEqual([
      queue("lib/queue.ts", "TASKS_QUEUE"),
      queue("lib/assistant/queue.ts", "ASSISTANT_QUEUE"),
    ]);
  });

  it.each(["release.yml", "ci.yml"])(
    "pins every action in %s to a commit SHA (or uses a local one)",
    (file) => {
      const uses = readFileSync(join(REPO, ".github/workflows", file), "utf8")
        .split("\n")
        .filter((l) => l.trim().startsWith("uses:"));
      expect(uses.length).toBeGreaterThan(3);
      for (const l of uses) {
        expect(l).toMatch(
          /uses: (\.\/\.github\/actions\/[\w.-]+|[\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+)$/
        );
      }
    }
  );

  it("runs the app image's services under an init that forwards signals", () => {
    // bun as PID 1 ignores SIGTERM: without an init, TERM to the updater's
    // `docker compose run` (systemd stop or timeout) would not stop a one-off
    // load or migrate, and the run would hang until SIGKILL with no rollback.
    const compose = parseYaml(readFileSync(COMPOSE, "utf8")) as {
      services: Record<string, { init?: boolean }>;
    };
    for (const service of ["app", "migrate", "terminal"]) {
      expect(compose.services[service]?.init, service).toBe(true);
    }
  });

  it("release.yml uploads every install asset", () => {
    const workflow = readFileSync(WORKFLOW, "utf8");
    for (const asset of [
      "release.json",
      "ops/install/install.sh",
      "ops/install/update.sh",
      "ops/install/compose.yaml",
      "ops/install/env.example",
      "ops/install/menara-updater@.path",
      "ops/install/menara-updater@.service",
    ]) {
      expect(workflow).toContain(asset);
    }
  });

  it("release.yml attests exactly the assets it uploads", () => {
    type Step = { name?: string; with?: Record<string, string> };
    const workflow = parseYaml(readFileSync(WORKFLOW, "utf8")) as {
      jobs: { release: { steps: Step[] } };
    };
    const steps = workflow.jobs.release.steps;
    const list = (name: string, key: string) => {
      const step = steps.find((s) => s.name === name);
      return (step?.with?.[key] ?? "").split("\n").filter(Boolean).sort();
    };
    const uploaded = list("Publish the GitHub Release", "files");
    expect(uploaded.length).toBeGreaterThan(0);
    expect(list("Attest the release assets", "subject-path")).toEqual(uploaded);
  });
});

// QUEUE_JOBS runs inside the old valkey container; the --dry-run tests stub
// its result. Here the script itself runs against a stub valkey-cli whose
// output mimics the real one when not on a tty: an empty ZRANGE prints a
// single empty line.
describe("install.sh QUEUE_JOBS", () => {
  const script = (() => {
    const match = /^QUEUE_JOBS='([\s\S]*?)'$/m.exec(
      readFileSync(SCRIPT, "utf8")
    );
    if (!match?.[1]) throw new Error("QUEUE_JOBS not found in install.sh");
    return match[1];
  })();

  function count(
    delayed: Record<string, string>,
    lists: Record<string, string> = {}
  ): string {
    const bin = mkdtempSync(join(tmpdir(), "queue-jobs-"));
    try {
      const cases = [
        ...Object.entries(delayed).map(
          ([q, out]) =>
            `  "ZRANGE bull:${q}:delayed 0 -1") printf '%s' '${out}' ;;`
        ),
        ...Object.entries(lists).map(
          ([key, n]) => `  "LLEN ${key}"|"ZCARD ${key}") echo ${n} ;;`
        ),
      ].join("\n");
      writeFileSync(
        join(bin, "valkey-cli"),
        `#!/bin/sh\ncase "$*" in\n${cases}\n  ZRANGE*) printf '\\n' ;;\n  *) echo 0 ;;\nesac\n`
      );
      chmodSync(join(bin, "valkey-cli"), 0o755);
      const r = spawnSync(
        "sh",
        ["-c", script, "sh", "oldtool-tasks", "oldtool-assistant"],
        {
          env: { PATH: `${bin}:/usr/bin:/bin` },
          encoding: "utf8",
        }
      );
      return r.stdout.trim();
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  }

  it("counts nothing for empty queues whose delayed set prints an empty line", () => {
    expect(count({})).toBe("0");
  });

  it("ignores a job scheduler's next runs", () => {
    expect(
      count({
        "oldtool-tasks":
          "repeat:deploy-lock-sweep:1795289473660\nrepeat:instance-backup:1795375800000\n",
      })
    ).toBe("0");
  });

  it("counts real delayed, waiting and active jobs", () => {
    expect(
      count(
        { "oldtool-tasks": "repeat:deploy-lock-sweep:1\n42\n" },
        { "bull:oldtool-assistant:wait": "2", "bull:oldtool-tasks:active": "1" }
      )
    ).toBe("4");
  });
});
