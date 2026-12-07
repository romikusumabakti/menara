import { type ChildProcess, spawn } from "node:child_process";
import type { AddressInfo } from "node:net";
import net from "node:net";
import { Server, utils } from "ssh2";

// An in-process sshd (ssh2's Server) for the DB client's scratch suites. It
// accepts one password, forwards direct-tcpip channels with net.connect
// (like sshd's AllowTcpForwarding) and runs the exec commands `allowed`
// accepts on this machine (so container commands reach local Podman). A
// command runs as `sh -c 'exec <command>'`, so the child is the command
// itself (a test can signal the `podman exec` client). Closing a channel
// behaves like OpenSSH for a session without a pty: the command's stdin is
// closed and no signal is sent.

export type ScratchExec = {
  command: string;
  child: ChildProcess;
  exited: Promise<number | null>;
};

export type ScratchSshd = {
  port: number;
  forwards: string[];
  execs: ScratchExec[];
  close(): Promise<void>;
};

export async function startScratchSshd(options: {
  password: string;
  allowed: (command: string) => boolean;
}): Promise<ScratchSshd> {
  const forwards: string[] = [];
  const execs: ScratchExec[] = [];
  const sockets = new Set<net.Socket>();
  const hostKey = utils.generateKeyPairSync("ed25519").private;
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    client.on("error", () => {});
    client.on("authentication", (ctx) => {
      if (ctx.method === "password" && ctx.password === options.password) {
        ctx.accept();
      } else ctx.reject(["password"]);
    });
    client.on("tcpip", (accept, reject, info) => {
      forwards.push(`${info.destIP}:${info.destPort}`);
      const socket = net.connect(info.destPort, info.destIP);
      sockets.add(socket);
      socket.once("error", () => {
        sockets.delete(socket);
        reject?.();
      });
      socket.once("connect", () => {
        const channel = accept?.();
        if (!channel) {
          socket.destroy();
          return;
        }
        socket.pipe(channel).pipe(socket);
        channel.on("close", () => socket.destroy());
        socket.on("close", () => {
          sockets.delete(socket);
          channel.close();
        });
      });
    });
    client.on("session", (acceptSession) => {
      const session = acceptSession();
      session.on("exec", (acceptExec, rejectExec, info) => {
        if (!options.allowed(info.command)) {
          rejectExec?.();
          return;
        }
        const channel = acceptExec();
        const child = spawn("sh", ["-c", `exec ${info.command}`], {
          stdio: ["pipe", "pipe", "pipe"],
        });
        const exited = new Promise<number | null>((resolve) =>
          child.on("close", (code) => resolve(code))
        );
        execs.push({ command: info.command, child, exited });
        channel.pipe(child.stdin);
        child.stdout.pipe(channel, { end: false });
        child.stderr.pipe(channel.stderr, { end: false });
        child.stdin.on("error", () => {});
        child.on("close", (code) => {
          channel.exit(code ?? 1);
          channel.end();
        });
        channel.on("close", () => {
          child.stdin.end();
          child.stdout.unpipe(channel);
          child.stderr.unpipe(channel.stderr);
        });
      });
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve())
  );
  return {
    port: (server.address() as AddressInfo).port,
    forwards,
    execs,
    async close() {
      for (const exec of execs) exec.child.stdin?.end();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
