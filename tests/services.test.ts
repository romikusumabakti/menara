import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  buildControlCommand,
  buildDbShellCommand,
  buildFollowLogsCommand,
  buildLogsCommand,
  buildMysqlCommand,
  buildSqlcmdCommand,
  buildStatusCommand,
  dbAdminUser,
  findService,
  getService,
  hasService,
  parseServiceState,
} from "@/lib/services";
import { shq } from "@/lib/sh";

const passwordServer = {
  username: "ops",
  auth: "password",
  password: "p@ss'word",
} as const;
const keyServer = { username: "ops", auth: "key", password: null } as const;
const rootServer = { username: "root", auth: "key", password: null } as const;

describe("parseServiceState", () => {
  describe("docker", () => {
    it("maps 'running' to running", () => {
      expect(parseServiceState("docker", "running\n")).toBe("running");
    });
    it("maps the not-found marker to not-found", () => {
      expect(parseServiceState("docker", "__menara_not_found__")).toBe(
        "not-found"
      );
    });
    it("maps any other status (e.g. exited) to stopped", () => {
      expect(parseServiceState("docker", "exited")).toBe("stopped");
    });
    it("maps empty output to unknown", () => {
      expect(parseServiceState("docker", "   ")).toBe("unknown");
    });
  });

  describe("systemd", () => {
    it("maps active/activating to running", () => {
      expect(parseServiceState("systemd", "active")).toBe("running");
      expect(parseServiceState("systemd", "activating")).toBe("running");
    });
    it("maps inactive/deactivating/failed to stopped", () => {
      expect(parseServiceState("systemd", "inactive")).toBe("stopped");
      expect(parseServiceState("systemd", "deactivating")).toBe("stopped");
      expect(parseServiceState("systemd", "failed")).toBe("stopped");
    });
    it("maps 'unknown' literal to not-found", () => {
      expect(parseServiceState("systemd", "unknown")).toBe("not-found");
    });
    it("maps empty output to unknown", () => {
      expect(parseServiceState("systemd", "")).toBe("unknown");
    });
    it("maps an unrecognized value to unknown", () => {
      expect(parseServiceState("systemd", "reloading")).toBe("unknown");
    });
  });

  describe("kubernetes", () => {
    it("maps the not-found marker to not-found", () => {
      expect(parseServiceState("kubernetes", "__menara_not_found__")).toBe(
        "not-found"
      );
    });
    it("maps desired=0 to stopped", () => {
      expect(parseServiceState("kubernetes", "0 ")).toBe("stopped");
    });
    it("maps desired>=1 with ready>=1 to running", () => {
      expect(parseServiceState("kubernetes", "1 1")).toBe("running");
    });
    it("maps desired>=1 with ready absent/0 to stopped", () => {
      expect(parseServiceState("kubernetes", "1 ")).toBe("stopped");
      expect(parseServiceState("kubernetes", "2 0")).toBe("stopped");
    });
    it("maps non-numeric desired to unknown", () => {
      expect(parseServiceState("kubernetes", "x y")).toBe("unknown");
    });
    it("maps empty output to unknown", () => {
      expect(parseServiceState("kubernetes", "")).toBe("unknown");
    });
  });
});

describe("buildStatusCommand", () => {
  it("quotes the docker service name and tolerates failure", () => {
    const cmd = buildStatusCommand("docker", "my-svc");
    expect(cmd).toContain("docker container inspect");
    expect(cmd).toContain("'my-svc'");
    expect(cmd).toContain("__menara_not_found__");
  });

  it("quotes a name containing a single quote safely", () => {
    // The inner command is itself shq-wrapped, so the service name's single
    // quote ends up doubly escaped — just assert no raw unescaped break-out
    // sequence (`'a'b'`) survives and the marker fallback is still present.
    const cmd = buildStatusCommand("docker", "a'b");
    expect(cmd).not.toContain("inspect -f '{{.State.Status}}' 'a'b'");
    expect(cmd).toContain("__menara_not_found__");
  });

  it("uses kubectl for kubernetes", () => {
    const cmd = buildStatusCommand("kubernetes", "dep");
    expect(cmd).toContain("kubectl get deploy");
    expect(cmd).toContain("'dep'");
  });

  it("uses systemctl is-active for systemd", () => {
    const cmd = buildStatusCommand("systemd", "nginx");
    expect(cmd).toContain("systemctl is-active");
    expect(cmd).toContain("'nginx'");
  });
});

describe("buildControlCommand", () => {
  it("builds a docker control command without sudo", () => {
    expect(buildControlCommand("docker", "svc", "restart", keyServer)).toBe(
      "docker restart 'svc'"
    );
  });

  it("maps kubernetes restart to rollout restart", () => {
    expect(buildControlCommand("kubernetes", "dep", "restart", keyServer)).toBe(
      "kubectl rollout restart deploy 'dep'"
    );
  });

  it("maps kubernetes start/stop to scale", () => {
    expect(buildControlCommand("kubernetes", "dep", "start", keyServer)).toBe(
      "kubectl scale deploy 'dep' --replicas=1"
    );
    expect(buildControlCommand("kubernetes", "dep", "stop", keyServer)).toBe(
      "kubectl scale deploy 'dep' --replicas=0"
    );
  });

  it("feeds the sudo password via stdin for systemd and quotes both args", () => {
    // password is shq-quoted (the embedded quote is escaped)
    expect(
      buildControlCommand("systemd", "nginx", "start", passwordServer)
    ).toBe("printf '%s\\n' 'p@ss'\\''word' | sudo -S systemctl start 'nginx'");
  });

  it("uses sudo -n for systemd on a key server", () => {
    expect(buildControlCommand("systemd", "nginx", "start", keyServer)).toBe(
      "sudo -n systemctl start 'nginx'"
    );
  });

  it("runs systemctl directly as root", () => {
    expect(buildControlCommand("systemd", "nginx", "start", rootServer)).toBe(
      "systemctl start 'nginx'"
    );
  });
});

describe("buildDbShellCommand", () => {
  it("wraps the inner pipeline in docker exec ... bash -c", () => {
    const cmd = buildDbShellCommand("docker", "pg", "pg_dump db");
    expect(cmd).toBe("docker exec 'pg' bash -c 'pg_dump db'");
  });

  it("wraps the inner pipeline in kubectl exec for kubernetes", () => {
    const cmd = buildDbShellCommand("kubernetes", "pg", "pg_dump db");
    expect(cmd).toBe("kubectl exec deploy/'pg' -- bash -c 'pg_dump db'");
  });

  it("runs plain bash -c for systemd without runAsUser", () => {
    expect(buildDbShellCommand("systemd", "pg", "pg_dump db")).toBe(
      "bash -c 'pg_dump db'"
    );
  });

  it("uses sudo -S -u when runAsUser is set on a password server", () => {
    const cmd = buildDbShellCommand("systemd", "pg", "pg_dump db", {
      runAsUser: "postgres",
      server: { username: "ops", auth: "password", password: "secret" },
    });
    expect(cmd).toBe(
      "printf '%s\\n' 'secret' | sudo -S -u 'postgres' bash -c 'pg_dump db'"
    );
  });

  it("uses sudo -n -u when runAsUser is set on a key server", () => {
    const cmd = buildDbShellCommand("systemd", "pg", "pg_dump db", {
      runAsUser: "postgres",
      server: keyServer,
    });
    expect(cmd).toBe("sudo -n -u 'postgres' bash -c 'pg_dump db'");
  });

  it("uses runuser when runAsUser is set and the SSH user is root", () => {
    const cmd = buildDbShellCommand("systemd", "pg", "pg_dump db", {
      runAsUser: "postgres",
      server: rootServer,
    });
    expect(cmd).toBe("runuser -u 'postgres' -- bash -c 'pg_dump db'");
  });

  it("THROWS when runAsUser is set without a server", () => {
    expect(() =>
      buildDbShellCommand("systemd", "pg", "pg_dump db", {
        runAsUser: "postgres",
      })
    ).toThrow(/server is required/);
  });
});

describe("buildFollowLogsCommand", () => {
  // The whole pipeline is shq-wrapped once more for `sh -c`.
  const journal =
    "journalctl -u 'app' -n 100 -f --no-pager --output=short-iso 2>&1";

  it("feeds the sudo password to journalctl on a password server", () => {
    // Same bytes as before privilege modes existed.
    expect(buildFollowLogsCommand("systemd", "app", 100, passwordServer)).toBe(
      `sh -c ${shq(`printf '%s\\n' 'p@ss'\\''word' | sudo -S ${journal}`)}`
    );
  });

  it("uses sudo -n on a key server", () => {
    expect(buildFollowLogsCommand("systemd", "app", 100, keyServer)).toBe(
      `sh -c ${shq(`sudo -n ${journal}`)}`
    );
  });

  it("runs journalctl directly as root", () => {
    expect(buildFollowLogsCommand("systemd", "app", 100, rootServer)).toBe(
      `sh -c ${shq(journal)}`
    );
  });
});

describe("buildLogsCommand (non-follow)", () => {
  it("tails without following, per backend", () => {
    const opts = { follow: false } as const;
    expect(buildLogsCommand("docker", "app", 50, keyServer, opts)).toBe(
      `sh -c ${shq("docker logs --tail 50 --timestamps 'app' 2>&1")}`
    );
    expect(buildLogsCommand("kubernetes", "app", 50, keyServer, opts)).toBe(
      `sh -c ${shq("kubectl logs deploy/'app' --tail=50 --timestamps 2>&1")}`
    );
    expect(buildLogsCommand("systemd", "app", 50, rootServer, opts)).toBe(
      `sh -c ${shq("journalctl -u 'app' -n 50 --no-pager --output=short-iso 2>&1")}`
    );
  });

  it("adds a quoted --since", () => {
    const opts = { follow: false, sinceSeconds: 1800 } as const;
    expect(buildLogsCommand("docker", "app", 50, keyServer, opts)).toBe(
      `sh -c ${shq("docker logs --tail 50 --timestamps --since '1800s' 'app' 2>&1")}`
    );
    expect(buildLogsCommand("kubernetes", "app", 50, keyServer, opts)).toBe(
      `sh -c ${shq("kubectl logs deploy/'app' --tail=50 --timestamps --since='1800s' 2>&1")}`
    );
    expect(buildLogsCommand("systemd", "app", 50, rootServer, opts)).toBe(
      `sh -c ${shq("journalctl -u 'app' -n 50 --since='-1800s' --no-pager --output=short-iso 2>&1")}`
    );
  });

  // What each backend's binary receives after the remote shell has parsed
  // the command: stubs on PATH print their argv, one argument per line.
  // Flag syntax checked against the upstream docs (2026-11): `docker logs
  // --since` takes a Go duration or a timestamp, `kubectl logs --since` a
  // relative duration like 5s, journalctl `--since` a systemd.time(7)
  // timestamp, where `-<span>` means now minus the span. Not run against a
  // live docker, kubectl or journalctl.
  it("hands each backend the exact argv, --since included", () => {
    const bin = mkdtempSync(join(tmpdir(), "menara-logs-argv-"));
    try {
      for (const name of ["docker", "kubectl", "journalctl"]) {
        const path = join(bin, name);
        writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' "${name}" "$@"\n`);
        chmodSync(path, 0o755);
      }
      const argv = (command: string) =>
        execFileSync("sh", ["-c", command], {
          encoding: "utf8",
          env: { PATH: `${bin}:/usr/bin:/bin` },
        })
          .trimEnd()
          .split("\n");
      const opts = { follow: false, sinceSeconds: 3600 } as const;
      expect(
        argv(buildLogsCommand("docker", "acme-api", 50, keyServer, opts))
      ).toEqual([
        "docker",
        "logs",
        "--tail",
        "50",
        "--timestamps",
        "--since",
        "3600s",
        "acme-api",
      ]);
      expect(
        argv(buildLogsCommand("kubernetes", "acme-api", 50, keyServer, opts))
      ).toEqual([
        "kubectl",
        "logs",
        "deploy/acme-api",
        "--tail=50",
        "--timestamps",
        "--since=3600s",
      ]);
      expect(
        argv(buildLogsCommand("systemd", "acme-api", 50, rootServer, opts))
      ).toEqual([
        "journalctl",
        "-u",
        "acme-api",
        "-n",
        "50",
        "--since=-3600s",
        "--no-pager",
        "--output=short-iso",
      ]);
    } finally {
      rmSync(bin, { recursive: true, force: true });
    }
  });

  it("quotes a hostile service name", () => {
    expect(
      buildLogsCommand("docker", "a'; id #", 5, keyServer, { follow: false })
    ).toBe(
      `sh -c ${shq(`docker logs --tail 5 --timestamps ${shq("a'; id #")} 2>&1`)}`
    );
  });
});

describe("buildSqlcmdCommand", () => {
  // The inner pipeline is shq-wrapped again by buildDbShellCommand, so the
  // single quotes get re-escaped — assert on quote-free tokens that survive.
  it("pipes the query into a probed sqlcmd invocation", () => {
    const cmd = buildSqlcmdCommand("SELECT 1", "sa", "pw", "docker", "sql");
    expect(cmd).toContain("SELECT 1");
    // tool path probed before PATH fallback
    expect(cmd).toContain("/opt/mssql-tools18/bin/sqlcmd");
    expect(cmd).toContain("/opt/mssql-tools/bin/sqlcmd");
    expect(cmd).toContain("exec sqlcmd");
    // wrapped in the service exec environment
    expect(cmd.startsWith("docker exec 'sql' bash -c ")).toBe(true);
  });

  it("forwards the user and password to sqlcmd's -U/-P flags", () => {
    const cmd = buildSqlcmdCommand(
      "SELECT 1",
      "menara",
      "p@ssword",
      "systemd",
      "sql"
    );
    expect(cmd).toContain("menara");
    expect(cmd).toContain("p@ssword");
  });

  it("turns sqlcmd's variable substitution off (-x): a $(…) in a name stays literal", () => {
    const cmd = buildSqlcmdCommand(
      "SELECT N'cnry$(HOME)x'",
      "sa",
      "pw",
      "docker",
      "sql"
    );
    expect(cmd).toMatch(/-r0[^a-z]+-x/);
  });

  it("appends extraArgs to the sqlcmd argument list", () => {
    const base = buildSqlcmdCommand("SELECT 1", "sa", "pw", "docker", "sql");
    const withArgs = buildSqlcmdCommand(
      "SELECT 1",
      "sa",
      "pw",
      "docker",
      "sql",
      ["-h", "-1", "-W"]
    );
    expect(base).not.toContain("-W");
    expect(withArgs).toContain("-h");
    expect(withArgs).toContain("-W");
  });
});

describe("dbAdminUser", () => {
  it("falls back to each engine's conventional superuser", () => {
    expect(dbAdminUser("postgres", null)).toBe("postgres");
    expect(dbAdminUser("mssql", null)).toBe("sa");
    expect(dbAdminUser("mysql", null)).toBe("root");
  });

  it("prefers a configured account, ignoring blank input", () => {
    expect(dbAdminUser("mysql", "menara")).toBe("menara");
    // A whitespace-only value is what an untouched form field submits; it must
    // not become the login.
    expect(dbAdminUser("mysql", "   ")).toBe("root");
    expect(dbAdminUser("mysql", undefined)).toBe("root");
  });
});

describe("buildMysqlCommand", () => {
  it("probes for the MariaDB binary before the MySQL one", () => {
    const cmd = buildMysqlCommand("SELECT 1", "root", "pw", "docker", "my");
    expect(cmd).toContain("command -v mariadb ");
    expect(cmd).toContain("command -v mysql)");
    expect(cmd).toContain("SELECT 1");
    expect(cmd.startsWith("docker exec 'my' bash -c ")).toBe(true);
  });

  it("passes the password via MYSQL_PWD, never as a flag", () => {
    const cmd = buildMysqlCommand("SELECT 1", "root", "p@ss", "systemd", "my");
    expect(cmd).toContain("export MYSQL_PWD=");
    expect(cmd).toContain("p@ss");
    // `-p<password>` would put the secret in argv, where `ps` exposes it.
    expect(cmd).not.toContain("-pp@ss");
    expect(cmd).not.toContain("--password");
  });

  it("forces TCP so the unix_socket auth plugin can't shadow the login", () => {
    const cmd = buildMysqlCommand("SELECT 1", "menara", "pw", "docker", "my");
    expect(cmd).toContain("-h 127.0.0.1");
    expect(cmd).toContain("menara");
  });

  it("appends extraArgs to the client argument list", () => {
    const base = buildMysqlCommand("SELECT 1", "root", "pw", "docker", "my");
    const withArgs = buildMysqlCommand(
      "SELECT 1",
      "root",
      "pw",
      "docker",
      "my",
      ["-N", "-B"]
    );
    expect(base).not.toContain("-N");
    expect(withArgs).toContain("-N");
    expect(withArgs).toContain("-B");
  });
});

describe("findService / hasService", () => {
  const env = {
    id: "env-1",
    services: [{ role: "db" }, { role: "backend" }],
  };

  it("findService returns the service of that role", () => {
    expect(findService(env, "db")).toBe(env.services[0]);
  });

  it("findService returns undefined for a missing role", () => {
    expect(findService(env, "frontend")).toBeUndefined();
  });

  it("hasService reports presence", () => {
    expect(hasService(env, "backend")).toBe(true);
    expect(hasService(env, "frontend")).toBe(false);
  });

  it("getService still throws for a missing role", () => {
    expect(() => getService(env, "frontend")).toThrow(
      "environment env-1 has no frontend service"
    );
  });
});
