import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

// run_command against a real sshd: a throwaway OpenSSH container
// (linuxserver/openssh-server, the local image), created and removed by its
// name, never pruned. Proves what the unit tests can only fake: the remote
// `timeout` stops a long command (and what it started) on the server, an
// output flood is capped, and the quoting survives a real shell.
//
//   SERVER_COMMANDS_SCRATCH=1 bun --bun vitest run tests/server-commands-scratch.test.ts

const enabled = process.env.SERVER_COMMANDS_SCRATCH === "1";
const CONTAINER = "menara-ssh-scratch-12b";
const IMAGE = "docker.io/linuxserver/openssh-server:latest";
const USER = "acme";
// Never printed; the container lives for this suite only.
const PASSWORD = randomBytes(18).toString("base64url");

const podman = (...args: string[]) =>
  execFileSync("podman", args, { encoding: "utf8" }).trim();

describe.skipIf(!enabled)("run_command on a real sshd", async () => {
  const { runRemoteCommandCapped } = await import("@/lib/ssh");
  const { remoteCommandLine, SERVER_COMMAND_MAX_OUTPUT_BYTES } = await import(
    "@/server/services/server-commands"
  );
  let port = 0;
  const target = () => ({
    serverId: null,
    host: "127.0.0.1",
    port,
    username: USER,
    password: PASSWORD,
    auth: "password" as const,
  });
  // What the core does: the line, the local bound (n + 10 s), the cap.
  const run = (command: string, timeoutSeconds: number) =>
    runRemoteCommandCapped(
      target(),
      remoteCommandLine(command, "", timeoutSeconds),
      {
        timeoutMs: (timeoutSeconds + 10) * 1000,
        maxBytes: SERVER_COMMAND_MAX_OUTPUT_BYTES,
      }
    );
  // Processes in the container whose command line matches (none: empty).
  const remoteProcesses = (pattern: string) =>
    spawnSync("podman", ["exec", CONTAINER, "pgrep", "-f", pattern], {
      encoding: "utf8",
    }).stdout.trim();

  beforeAll(async () => {
    spawnSync("podman", ["rm", "-f", CONTAINER]);
    podman(
      "run",
      "-d",
      "--name",
      CONTAINER,
      "-e",
      "PUID=1000",
      "-e",
      "PGID=1000",
      "-e",
      "PASSWORD_ACCESS=true",
      "-e",
      `USER_NAME=${USER}`,
      "-e",
      `USER_PASSWORD=${PASSWORD}`,
      "-p",
      "127.0.0.1::2222",
      IMAGE
    );
    port = Number(podman("port", CONTAINER, "2222").split(":").pop());
    // sshd comes up after the container's init: retry a trivial command.
    const deadline = Date.now() + 60_000;
    for (;;) {
      try {
        const ready = await run("true", 5);
        if (ready.code === 0) break;
      } catch (error) {
        if (Date.now() > deadline) throw error;
      }
      await new Promise((r) => setTimeout(r, 1000));
    }
  }, 90_000);

  afterAll(() => {
    spawnSync("podman", ["rm", "-f", CONTAINER]);
  });

  it("stops sleep 900 at a 2 s timeout and leaves no process behind", async () => {
    const started = Date.now();
    const result = await run("sleep 900", 2);
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(result.timedOut).toBe(false);
    // `timeout`'s own exit: the command was stopped on the server.
    expect(result.code).toBe(124);
    expect(remoteProcesses("sleep 900")).toBe("");
  }, 30_000);

  it("also stops what the command started (a child of the script's shell)", async () => {
    const result = await run("cd / && sleep 901; echo after", 2);
    expect(result.code).toBe(124);
    expect(result.output).not.toContain("after");
    expect(remoteProcesses("sleep 901")).toBe("");
  }, 30_000);

  it("caps an output flood at 64 KiB with the truncation flag", async () => {
    const result = await run("yes acme | head -c 1000000; echo done >&2", 20);
    expect(result.code).toBe(0);
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.output)).toBe(
      SERVER_COMMAND_MAX_OUTPUT_BYTES
    );
  }, 30_000);

  it("answers a failing command's exit code and its stderr", async () => {
    const result = await run("echo oops >&2; exit 3", 5);
    expect(result).toMatchObject({
      code: 3,
      output: "oops\n",
      truncated: false,
      timedOut: false,
      lost: false,
    });
  }, 30_000);

  it("keeps quotes, semicolons and newlines inside the script", async () => {
    const result = await run(
      `printf '%s\\n' "it's" 'a "b"'; echo one;echo two\necho $((1 + 1))`,
      5
    );
    expect(result.output).toBe(`it's\na "b"\none\ntwo\n2\n`);
  }, 30_000);
});
