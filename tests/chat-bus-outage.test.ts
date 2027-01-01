import { createServer, type Server, type Socket } from "node:net";
import { afterEach, expect, it, vi } from "vitest";

// The publisher with its own connection settings, not a stand-in, against a
// port nobody listens on and a server that takes the connection and never
// says a word.

const previous = process.env.REDIS_URL;
let server: Server | undefined;
const sockets = new Set<Socket>();
afterEach(async () => {
  if (previous === undefined) delete process.env.REDIS_URL;
  else process.env.REDIS_URL = previous;
  for (const socket of sockets) socket.destroy();
  await new Promise((resolve) => server?.close(resolve) ?? resolve(null));
  server = undefined;
});

async function listen(): Promise<number> {
  server = createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
  });
  await new Promise<void>((resolve) =>
    server?.listen(0, "127.0.0.1", () => resolve())
  );
  return (server.address() as { port: number }).port;
}

it.each(["is down", "never answers"])(
  "gives up on an event within its limit when Valkey %s",
  async (state) => {
    const port = await listen();
    if (state === "is down") {
      await new Promise((resolve) => server?.close(resolve));
      server = undefined;
    }
    process.env.REDIS_URL = `redis://127.0.0.1:${port}`;
    vi.resetModules();
    const { publishChatEvent } = await import("@/lib/chat/bus");
    const { onChatEventsLost } = await import("@/lib/chat/lost-events");
    const lost = vi.fn();
    onChatEventsLost(lost);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const startedAt = performance.now();
    await publishChatEvent(["ua"], {
      conversationId: "c1",
      rootId: null,
      messageId: "m1",
      change: "created",
      affectsUnread: true,
    });
    expect(performance.now() - startedAt).toBeLessThan(1_500);
    expect(error).toHaveBeenCalledTimes(1);
    error.mockRestore();
    await vi.waitFor(() => expect(lost).toHaveBeenCalledTimes(1), 3_000);
  }
);
