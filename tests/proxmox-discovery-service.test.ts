import { beforeEach, describe, expect, it, vi } from "vitest";

// Discovery, adopt and link services without a database: org server:manage
// guards every one of them before anything is read, and the pure parts (the
// Proxmox web link, the adopt host, the suggestion filter). The database
// behaviour is in proxmox-discovery-scratch.test.ts.

const state = vi.hoisted(() => ({ role: "observer" as string, dbUsed: 0 }));

vi.mock("@/lib/auth-session", () => ({
  requireSession: vi.fn(async () => ({
    user: { id: "user-1", role: state.role },
    session: { signInMethod: "passkey" },
  })),
}));

vi.mock("@/lib/authz", async () => {
  const { canOrg } = await import("@/lib/permissions");
  const { HTTPException } = await import("hono/http-exception");
  return {
    requireOrgPermission: vi.fn(async (perms: Parameters<typeof canOrg>[1]) => {
      if (!canOrg(state.role as "admin", perms)) {
        throw new HTTPException(403, { message: "Forbidden" });
      }
      return { user: { id: "user-1", role: state.role } };
    }),
  };
});

vi.mock("@/lib/activity", () => ({ recordActivity: vi.fn() }));

vi.mock("@/lib/db", () => {
  const touch = () => {
    state.dbUsed++;
    throw new Error("the database must not be read");
  };
  return {
    db: { select: touch, insert: touch, update: touch, transaction: touch },
  };
});

import {
  adoptHost,
  proxmoxWebUrl,
  visibleSuggestions,
} from "@/lib/proxmox/server-status";
import {
  adoptDefaults,
  adoptGuest,
  hideGuest,
  linkServer,
  linkSuggestions,
  listDiscovered,
  unhideGuest,
  unlinkServer,
  updateServerAddressFromGuest,
} from "@/server/services/proxmox-discovery";

const ID = "01a157bd-38bd-7b91-a3f3-c14d8dfffb01";
const ID2 = "01a157bd-38bd-7b91-a3f3-c14d8dfffb02";

describe("proxmox discovery permissions", () => {
  beforeEach(() => {
    state.role = "observer";
    state.dbUsed = 0;
  });

  it.each([
    ["listDiscovered", () => listDiscovered({})],
    ["hideGuest", () => hideGuest(ID)],
    ["unhideGuest", () => unhideGuest(ID)],
    ["adoptDefaults", () => adoptDefaults(ID)],
    [
      "adoptGuest",
      () =>
        adoptGuest(ID, {
          name: "x",
          host: "10.20.0.5",
          username: "ops",
          password: "secret",
        }),
    ],
    ["linkSuggestions", () => linkSuggestions()],
    ["linkServer", () => linkServer(ID, ID2)],
    ["unlinkServer", () => unlinkServer(ID)],
    ["updateServerAddressFromGuest", () => updateServerAddressFromGuest(ID)],
  ])("%s needs server:manage before any read", async (_name, call) => {
    await expect(call()).rejects.toMatchObject({ status: 403 });
    expect(state.dbUsed).toBe(0);
  });
});

describe("proxmox web link", () => {
  it("opens the guest in the node's web UI", () => {
    expect(proxmoxWebUrl("https://10.20.0.2:8006", "qemu", 101)).toBe(
      "https://10.20.0.2:8006/#v1:0:=qemu%2F101:4:::::::"
    );
    expect(proxmoxWebUrl("https://pve.example.test:443", "lxc", 7)).toBe(
      "https://pve.example.test:443/#v1:0:=lxc%2F7:4:::::::"
    );
  });
});

describe("adopt host", () => {
  it("takes the first config address over the name guess", () => {
    expect(
      adoptHost([
        { address: "10.20.0.24", source: "name" },
        { address: "10.20.0.99", source: "config" },
      ])
    ).toEqual({ host: "10.20.0.99", hostSource: "config" });
    expect(adoptHost([{ address: "10.20.0.24", source: "name" }])).toEqual({
      host: "10.20.0.24",
      hostSource: "name",
    });
    expect(adoptHost([])).toEqual({ host: null, hostSource: null });
  });
});

describe("visible suggestions", () => {
  it("drops linked, hidden and about-to-be-auto-linked guests and empty suggestions", () => {
    const out = visibleSuggestions(
      {
        autoLinks: [{ serverId: "s9", guestId: "g4" }],
        suggestions: [
          { serverId: "s1", guestIds: ["g1", "g2"], kind: "ambiguous" },
          { serverId: "s2", guestIds: ["g3"], kind: "guessed" },
          { serverId: "s3", guestIds: ["g4"], kind: "moved" },
          { serverId: "s4", guestIds: ["g5", "g1"], kind: "ambiguous" },
        ],
        drift: [],
      },
      new Set(["g2", "g3"]),
      new Map([
        ["s1", false],
        ["s4", true],
      ])
    );
    expect(out).toEqual([
      // One left of an ambiguous pair: still ambiguous for an unlinked server.
      { serverId: "s1", guestIds: ["g1"], kind: "ambiguous" },
      { serverId: "s4", guestIds: ["g5", "g1"], kind: "ambiguous" },
    ]);
    expect(
      visibleSuggestions(
        {
          autoLinks: [],
          suggestions: [
            { serverId: "s4", guestIds: ["g5", "g1"], kind: "ambiguous" },
          ],
          drift: [],
        },
        new Set(["g5"]),
        new Map([["s4", true]])
      )
    ).toEqual([{ serverId: "s4", guestIds: ["g1"], kind: "moved" }]);
  });
});
