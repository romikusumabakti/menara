import { describe, expect, it } from "vitest";
import { serverView, toSafeServer } from "@/lib/server-view";

describe("server views", () => {
  const row = {
    id: "s1",
    name: "Example 1",
    host: "app.example.test",
    username: "ops",
    auth: "key",
    password: null,
    sshKeyId: null,
    keyError: null,
    hostKeyOfferedFingerprint: null,
    proxmoxGuestId: null,
    resolvedAddresses: ["10.0.0.5"],
    resolvedAt: new Date("2026-12-04T08:00:00Z"),
  } as unknown as Parameters<typeof toSafeServer>[0];

  it("keeps the sync's DNS lookup out of the shape other objects show", () => {
    const safe = toSafeServer(row);
    expect(safe).not.toHaveProperty("resolvedAddresses");
    expect(safe).not.toHaveProperty("resolvedAt");
    expect(safe).toMatchObject({ host: "app.example.test" });
  });

  it("keeps the lookup in the admin server view", () => {
    expect(serverView(row)).toMatchObject({
      resolvedAddresses: ["10.0.0.5"],
      resolvedAt: new Date("2026-12-04T08:00:00Z"),
    });
  });
});
