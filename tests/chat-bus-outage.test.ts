import { createServer } from "node:net";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { publishChatEvent } from "@/lib/chat/bus";

// The publisher with its own connection settings, not a stand-in, against a
// port nobody listens on.

const previous = process.env.REDIS_URL;
beforeAll(async () => {
  const server = createServer();
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve())
  );
  const { port } = server.address() as { port: number };
  await new Promise((resolve) => server.close(resolve));
  process.env.REDIS_URL = `redis://127.0.0.1:${port}`;
});
afterAll(() => {
  if (previous === undefined) delete process.env.REDIS_URL;
  else process.env.REDIS_URL = previous;
});

it("gives up on an event within its limit when Valkey is down", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const startedAt = performance.now();
  await publishChatEvent(["ua"], {
    conversationId: "c1",
    rootId: null,
    messageId: "m1",
    change: "message",
    affectsUnread: true,
  });
  expect(performance.now() - startedAt).toBeLessThan(3_500);
  expect(error).toHaveBeenCalledTimes(1);
  error.mockRestore();
});
