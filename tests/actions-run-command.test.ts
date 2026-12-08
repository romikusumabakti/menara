import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AccessScope } from "@/lib/access-scope";
import type { OrgRole } from "@/lib/permissions";

// run_command (batch 12b Task 10): a command on a server for agents, with
// the terminal's rights (server:terminal; an infra-only server only to the
// org role's own) and always a strong approval (reasons strong + command)
// that shows the command with only its secret values masked, and the
// server's name and host. The command runs
// under a remote `timeout` and a local one, its stdout and stderr are capped
// at 64 KiB together and redacted, and a failing command is an answer, not
// an error. SSH is a fake ssh2 client (openSsh mocked) that records the
// command line and replays scripted output.

const ME = "0197f3a0-1b2c-7def-8000-0123456789a9";
const SERVER = "0197f3a0-1b2c-7def-8000-0123456789a1";
const VIA = {
  channel: "mcp" as const,
  client: "ACME Agent",
  clientId: "client-1",
};
const SECRET = "hunter2-live-db-password";

type Script = {
  /** Output chunks: [stream, text]. */
  chunks?: ["stdout" | "stderr", string][];
  code?: number | null;
  /** Never close the channel (the local timeout ends the call). */
  hang?: boolean;
  /** The connection breaks after the output (the command had started). */
  lose?: boolean;
  /** The channel closes with no exit status (a clean disconnect). */
  noExit?: boolean;
  /** The connection breaks after the exec request, before its answer. */
  loseBeforeAnswer?: boolean;
};

const state = vi.hoisted(() => ({
  activity: [] as Record<string, unknown>[],
  rows: [] as Record<string, unknown>[],
  commands: [] as string[],
  script: {} as Script,
  disposed: 0,
  connectError: null as Error | null,
}));

vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => {
    throw new Error("An agent call has no session");
  }),
  getServerSession: vi.fn(async () => null),
}));
vi.mock("@/lib/activity", () => ({
  recordActivity: async (input: Record<string, unknown>) => {
    state.activity.push(input);
  },
}));
vi.mock("@/lib/secrets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/secrets")>()),
  decryptNullable: (value: string | null) => value,
}));
vi.mock("@/lib/db", () => {
  const q: Record<string, unknown> = {};
  for (const m of ["from", "where", "limit"]) q[m] = () => q;
  // biome-ignore lint/suspicious/noThenProperty: a drizzle query is thenable.
  q.then = (resolve: (v: unknown) => unknown) => resolve(state.rows);
  return { db: { select: () => q }, pgClient: vi.fn() };
});
vi.mock("@/lib/ssh-session", () => ({
  openSsh: vi.fn(async () => {
    if (state.connectError) throw state.connectError;
    const client = new EventEmitter() as EventEmitter & {
      exec: (
        command: string,
        cb: (err: Error | undefined, channel: unknown) => void
      ) => void;
    };
    client.exec = (command, cb) => {
      state.commands.push(command);
      if (state.script.loseBeforeAnswer) {
        client.emit("error", new Error("read ECONNRESET"));
        cb(new Error("No response from server"), undefined);
        return;
      }
      const channel = new EventEmitter() as EventEmitter & {
        stderr: EventEmitter;
        end: () => void;
      };
      channel.stderr = new EventEmitter();
      channel.end = () => {};
      cb(undefined, channel);
      const {
        chunks = [],
        code = 0,
        hang = false,
        lose = false,
      } = state.script;
      queueMicrotask(() => {
        for (const [stream, text] of chunks) {
          (stream === "stdout" ? channel : channel.stderr).emit(
            "data",
            Buffer.from(text)
          );
        }
        if (hang) return;
        if (lose) {
          client.emit("error", new Error("read ECONNRESET"));
          return;
        }
        if (state.script.noExit) {
          // ssh2 emits the client's close, then closes the open channels.
          client.emit("close");
          channel.emit("close");
          return;
        }
        channel.emit("exit", code);
        channel.emit("close");
      });
    };
    return {
      client,
      dispose: () => {
        state.disposed++;
      },
    };
  }),
}));

const consumed = vi.hoisted(() => ({
  consumedApproval: vi.fn(
    async (): Promise<{ strong: boolean } | null> => null
  ),
  verifiedStrongReadGrant: vi.fn(async () => false),
}));
vi.mock("@/lib/approvals/consumed", () => consumed);
const approvals = vi.hoisted(() => ({
  requestApproval: vi.fn(async (_input: Record<string, unknown>) => ({
    id: "approval-1",
    url: "https://ops.example.com/approvals/approval-1",
    expiresAt: new Date("2026-12-08T10:10:00Z"),
    reused: false,
  })),
  consumeApproval: vi.fn(
    async (): Promise<{ status: string; id?: string }> => ({ status: "none" })
  ),
  peekApproval: vi.fn(async () => "none"),
  activeStrongReadGrant: vi.fn(async () => null),
  recentlyDeniedStrongReadGrant: vi.fn(async () => null),
  requestStrongReadGrant: vi.fn(),
}));
vi.mock("@/lib/approvals/store", () => approvals);

const { REFUSALS } = await import("@/lib/actions/areas/commands");
const { getAction } = await import("@/lib/actions/registry");
const { needsApproval } = await import("@/lib/actions/approval-rule");
const { actionScope } = await import("@/lib/mcp/tool-access");
const { runAgentAction } = await import("@/lib/actions/run-agent");
const { REDACTED_LINE } = await import("@/lib/assistant/secret-filter");
const { canonicalInputHash } = await import("@/lib/actions/input-hash");
const { MASKED_VALUE } = await import("@/lib/secret-values");
const { runRemoteCommandCapped } = await import("@/lib/ssh");
const { commandForDisplay, remoteCommandLine } = await import(
  "@/server/services/server-commands"
);

function scopeOf(orgRole: OrgRole): AccessScope {
  return {
    userId: ME,
    orgRole,
    projectRoles: {},
    seesAllProjects: orgRole === "admin" || orgRole === "infra",
  };
}
const admin = scopeOf("admin");
const engineer = scopeOf("engineer");
const caller = (scope: AccessScope) => ({
  scope,
  via: VIA,
  bindingKey: "client-1",
});

const def = () => {
  const found = getAction("commands.run");
  if (!found) throw new Error("missing commands.run");
  return found;
};

function approved(strong: boolean) {
  approvals.consumeApproval.mockResolvedValue({
    status: "consumed",
    id: "approval-7",
  });
  consumed.consumedApproval.mockResolvedValue({ strong });
}

const serverRow = (extra: Record<string, unknown> = {}) => ({
  id: SERVER,
  name: "acme-node",
  host: "10.0.0.5",
  username: "ops",
  password: "fictional",
  auth: "password",
  sftpRoot: "/srv/app",
  infraOnly: false,
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  state.activity = [];
  state.rows = [serverRow()];
  state.commands = [];
  state.script = {};
  state.disposed = 0;
  state.connectError = null;
  approvals.consumeApproval.mockResolvedValue({ status: "none" });
  consumed.consumedApproval.mockResolvedValue(null);
});

const run = (input: Record<string, unknown>, scope = admin) =>
  runAgentAction(caller(scope), "commands.run", { serverId: SERVER, ...input });

describe("the run_command action", () => {
  it("is commands.run under commands:run, always a strong approval with the command reason", () => {
    expect(def().mcpName).toBe("run_command");
    expect(def().area).toBe("commands");
    expect(actionScope(def())).toBe("commands:run");
    expect(
      needsApproval(def(), { serverId: SERVER, command: "uptime" }, null, admin)
        .reasons
    ).toEqual(["strong", "command"]);
  });

  it("asks the approval with only the command's secret values masked, running nothing", async () => {
    const result = await run({
      command: `PGPASSWORD=${SECRET} psql -c 'select 1'`,
    });
    expect(result.status).toBe("approvalRequired");
    expect(approvals.requestApproval).toHaveBeenCalledWith(
      expect.objectContaining({ reasons: ["strong", "command"], strong: true })
    );
    const command = `PGPASSWORD=${SECRET} psql -c 'select 1'\nsystemctl restart app`;
    const summary = def().summary({ serverId: SERVER, command });
    // The shared summary (the list, the row's plain columns) has no command;
    // the approver reads it verbatim from the sealed params (store-encrypted).
    expect(summary.params).toEqual({ serverId: SERVER, timeoutSeconds: 60 });
    expect(JSON.stringify(summary)).not.toContain(SECRET);
    expect(def().summarySealed?.({ serverId: SERVER, command })).toEqual({
      command,
    });
    expect(state.commands).toEqual([]);
  });

  it("names the server and its host as the approval's target", async () => {
    expect(
      await def().summaryTarget?.({ serverId: SERVER, command: "uptime" })
    ).toBe("acme-node (10.0.0.5)");
    state.rows = [];
    expect(
      await def().summaryTarget?.({ serverId: SERVER, command: "uptime" })
    ).toBeNull();
  });

  it("binds the approval to the raw command, folder, time limit: any change is a new approval", async () => {
    const base = { serverId: SERVER, command: `PGPASSWORD=${SECRET} psql` };
    const hashOf = (input: Record<string, unknown>) =>
      canonicalInputHash("commands.run", def().input.parse(input));
    const variants = [
      { ...base, command: "PGPASSWORD=other psql" },
      { ...base, cwd: "logs" },
      { ...base, timeoutSeconds: 61 },
    ];
    // The audit's masked command is the same for the first variant: the hash is not.
    expect(commandForDisplay(variants[0]!.command)).toBe(
      commandForDisplay(base.command)
    );
    for (const variant of variants) {
      expect(hashOf(variant), JSON.stringify(variant)).not.toBe(hashOf(base));
    }
    // The runner asks for the approval bound to this exact input's hash.
    await run({ command: base.command });
    await run({ command: base.command, timeoutSeconds: 61 });
    const hashes = approvals.consumeApproval.mock.calls.map(
      (call) => ((call as unknown[])[0] as { inputHash: string }).inputHash
    );
    expect(hashes).toEqual([
      hashOf(base),
      hashOf({ ...base, timeoutSeconds: 61 }),
    ]);
    expect(hashes[0]).not.toBe(hashes[1]);
  });

  it("refuses a role without server:terminal before any approval", async () => {
    const result = await run({ command: "uptime" }, scopeOf("qa"));
    expect(result).toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
  });

  it("refuses an approval not decided strongly", async () => {
    approved(false);
    const result = await run({ command: "uptime" });
    expect(result).toMatchObject({
      status: "refused",
      code: "strong_sign_in_required",
    });
    expect(state.commands).toEqual([]);
  });

  it("refuses an engineer an infra-only server's commands before any approval", async () => {
    state.rows = [serverRow({ infraOnly: true })];
    const result = await run({ command: "uptime" }, engineer);
    expect(result).toMatchObject({ status: "refused", code: "forbidden" });
    expect(approvals.requestApproval).not.toHaveBeenCalled();
    expect(approvals.requestStrongReadGrant).not.toHaveBeenCalled();
    expect(approvals.consumeApproval).not.toHaveBeenCalled();
    expect(state.commands).toEqual([]);
    // The org role's own right reaches it: an admin is asked as usual.
    await run({ command: "uptime" }, admin);
    expect(approvals.requestApproval).toHaveBeenCalledTimes(1);
  });

  it("answers a failing command's exit code and redacted output, recorded with the agent", async () => {
    approved(true);
    state.script = {
      chunks: [
        ["stdout", `config:\nDB_PASSWORD=${SECRET}\n`],
        ["stderr", "error: relation missing\n"],
      ],
      code: 3,
    };
    const result = await run({ command: `PASSWORD=${SECRET} ./migrate.sh` });
    expect(result).toEqual({
      status: "ok",
      output: {
        exitCode: 3,
        output: `config:\n${REDACTED_LINE}\nerror: relation missing\n`,
        truncated: false,
        timedOut: false,
      },
    });
    expect(state.commands).toEqual([
      `timeout --kill-after=5s 60s sh -c 'PASSWORD=${SECRET} ./migrate.sh'`,
    ]);
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "server.command",
        entityType: "server",
        entityId: SERVER,
        data: expect.objectContaining({
          server: "acme-node",
          command: `PASSWORD=${MASKED_VALUE} ./migrate.sh`,
          exitCode: 3,
          outcome: "done",
          approvalId: "approval-7",
          viaChannel: "mcp",
        }),
      }),
    ]);
    expect(JSON.stringify(state.activity)).not.toContain(SECRET);
    expect(state.disposed).toBe(1);
  });

  it("runs in a folder under the server's file root, and refuses one outside it", async () => {
    approved(true);
    await run({ command: "ls", cwd: "logs", timeoutSeconds: 5 });
    expect(state.commands).toEqual([
      `timeout --kill-after=5s 5s sh -c 'cd '\\''/srv/app/logs'\\'' && ls'`,
    ]);
    for (const cwd of ["../../etc", "logs'; reboot; '"]) {
      expect(await run({ command: "ls", cwd }), cwd).toMatchObject({
        status: "refused",
        code: "invalidPath",
      });
    }
    expect(state.commands).toHaveLength(1);
  });

  it("refuses a timeout outside 1–600 seconds and a command over 4000 characters by schema", async () => {
    for (const input of [
      { command: "uptime", timeoutSeconds: 0 },
      { command: "uptime", timeoutSeconds: 601 },
      { command: "x".repeat(4001) },
    ]) {
      expect(await run(input)).toMatchObject({
        status: "refused",
        code: "invalidInput",
      });
    }
  });

  it("caps the output at 64 KiB with the truncation flag", async () => {
    approved(true);
    state.script = {
      chunks: [
        ["stdout", "a".repeat(40 * 1024)],
        ["stderr", "b".repeat(40 * 1024)],
        ["stdout", "c".repeat(10)],
      ],
      code: 0,
    };
    const result = await run({ command: "yes" });
    const output = (
      result as { output: { output: string; truncated: boolean } }
    ).output;
    expect(output.truncated).toBe(true);
    expect(output.output).toHaveLength(64 * 1024);
    expect(output.output).not.toContain("c");
  });

  it("reports timeout's exit as timedOut only once its time has passed", async () => {
    approved(true);
    state.script = { code: 124 };
    // A command that exits 124 by itself, at once.
    expect(await run({ command: "exit 124", timeoutSeconds: 2 })).toMatchObject(
      {
        output: { exitCode: 124, timedOut: false },
      }
    );
    const now = Date.now();
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValueOnce(now)
      .mockReturnValue(now + 2_500);
    expect(
      await run({ command: "sleep 900", timeoutSeconds: 2 })
    ).toMatchObject({
      output: { exitCode: 124, timedOut: true },
    });
    clock.mockRestore();
  });

  it("records a command whose connection broke after it started, outcome unknown, and refuses with a code saying it may have run", async () => {
    approved(true);
    state.script = { chunks: [["stdout", "migrating\n"]], lose: true };
    const result = await run({ command: "./migrate.sh" });
    expect(result).toMatchObject({
      status: "refused",
      code: "commandOutcomeUnknown",
    });
    expect(state.activity).toEqual([
      expect.objectContaining({
        action: "server.command",
        data: expect.objectContaining({
          server: "acme-node",
          command: "./migrate.sh",
          outcome: "unknown",
          approvalId: "approval-7",
        }),
      }),
    ]);
    expect(state.disposed).toBe(1);
  });

  it("records a channel closed without an exit status, or a link broken before the exec's answer, as outcome unknown", async () => {
    for (const script of [{ noExit: true }, { loseBeforeAnswer: true }]) {
      approved(true);
      state.activity = [];
      state.script = script;
      expect(
        await run({ command: "reboot" }),
        JSON.stringify(script)
      ).toMatchObject({
        status: "refused",
        code: "commandOutcomeUnknown",
      });
      expect(state.activity).toEqual([
        expect.objectContaining({
          action: "server.command",
          data: expect.objectContaining({ outcome: "unknown" }),
        }),
      ]);
    }
  });

  it("answers an unreachable server as a coded refusal, recording nothing", async () => {
    approved(true);
    state.connectError = new Error("connect ECONNREFUSED");
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await run({ command: "uptime" })).toMatchObject({
      status: "refused",
      code: "unreachable",
    });
    expect(state.activity).toEqual([]);
  });

  it("words every refusal code in all five locales", () => {
    for (const locale of ["ar", "en", "es", "id", "zh"]) {
      const errors = JSON.parse(readFileSync(`messages/${locale}.json`, "utf8"))
        .actionErrors as Record<string, string>;
      for (const code of REFUSALS) {
        expect(errors[code], `${locale} ${code}`).toBeTruthy();
      }
    }
  });
});

describe("the capped remote run", () => {
  it("answers what arrived when the local clock runs out, and closes the connection", async () => {
    vi.useFakeTimers();
    try {
      state.script = { chunks: [["stdout", "partial\n"]], hang: true };
      const pending = runRemoteCommandCapped(
        {
          serverId: SERVER,
          host: "10.0.0.5",
          username: "ops",
          password: "p",
          auth: "password",
        },
        "sleep 900",
        { timeoutMs: 12_000, maxBytes: 1024 }
      );
      await vi.advanceTimersByTimeAsync(12_000);
      expect(await pending).toEqual({
        code: null,
        output: "partial\n",
        truncated: false,
        timedOut: true,
        lost: false,
        elapsedMs: 12_000,
      });
      expect(state.disposed).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("the remote command line", () => {
  // The line runs through a real local sh (and coreutils timeout): what the
  // command prints proves no quote, semicolon or newline escaped the script.
  const sh = (line: string) =>
    execFileSync("sh", ["-c", line], { encoding: "utf8" });

  it("keeps quotes, semicolons, newlines and $ inside the script", () => {
    const command = [
      `printf '%s\\n' "it's" 'a "b"'; echo one;echo two`,
      "echo three && echo $((1 + 1))",
      `echo '$HOME stays literal'`,
    ].join("\n");
    expect(sh(remoteCommandLine(command, "", 5))).toBe(
      `it's\na "b"\none\ntwo\nthree\n2\n$HOME stays literal\n`
    );
  });

  it("hands the command to sh -c verbatim: a quote does not end the script", () => {
    const command = `echo safe'; echo INJECTED; echo '`;
    const line = remoteCommandLine(command, "", 5);
    expect(line.startsWith("timeout --kill-after=5s 5s sh -c '")).toBe(true);
    expect(sh(line)).toBe("safe; echo INJECTED; echo \n");
  });

  it("changes into the folder first", () => {
    expect(sh(remoteCommandLine("pwd", "/tmp", 5))).toBe("/tmp\n");
  });
});
