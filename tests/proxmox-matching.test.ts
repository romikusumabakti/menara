import { describe, expect, it } from "vitest";
import {
  computeLinks,
  type GuestAddrs,
  type ServerAddrs,
} from "@/lib/proxmox/matching";

const guest = (
  guestId: string,
  addresses: GuestAddrs["addresses"],
  extra: Partial<GuestAddrs> = {}
): GuestAddrs => ({
  guestId,
  connectionId: "c1",
  missing: false,
  hidden: false,
  linkedServerId: null,
  addresses,
  ...extra,
});
const server = (
  serverId: string,
  addresses: string[],
  linkedGuestId: string | null = null
): ServerAddrs => ({ serverId, linkedGuestId, addresses });
const cfg = (address: string) => ({ address, source: "config" as const });
const nm = (address: string) => ({ address, source: "name" as const });

describe("computeLinks", () => {
  it("auto-links a unique config match", () => {
    const r = computeLinks(
      [server("s1", ["10.0.0.5"])],
      [guest("g1", [cfg("10.0.0.5")]), guest("g2", [cfg("10.0.0.6")])]
    );
    expect(r.autoLinks).toEqual([{ serverId: "s1", guestId: "g1" }]);
    expect(r.suggestions).toEqual([]);
    expect(r.drift).toEqual([]);
  });

  it("suggests, never auto-links, a unique guessed match", () => {
    const r = computeLinks(
      [server("s1", ["10.0.0.5"])],
      [guest("g1", [nm("10.0.0.5")])]
    );
    expect(r.autoLinks).toEqual([]);
    expect(r.suggestions).toEqual([
      { serverId: "s1", guestIds: ["g1"], kind: "guessed" },
    ]);
  });

  it("prefers a unique config match over a name match", () => {
    const r = computeLinks(
      [server("s1", ["10.0.0.5"])],
      [guest("g1", [cfg("10.0.0.5")]), guest("g2", [nm("10.0.0.5")])]
    );
    expect(r.autoLinks).toEqual([{ serverId: "s1", guestId: "g1" }]);
    expect(r.suggestions).toEqual([]);
  });

  it("marks two guests with the same config address as ambiguous", () => {
    const r = computeLinks(
      [server("s1", ["10.0.0.5"])],
      [guest("g1", [cfg("10.0.0.5")]), guest("g2", [cfg("10.0.0.5")])]
    );
    expect(r.autoLinks).toEqual([]);
    expect(r.suggestions).toEqual([
      { serverId: "s1", guestIds: ["g1", "g2"], kind: "ambiguous" },
    ]);
  });

  it("marks several name matches as ambiguous", () => {
    const r = computeLinks(
      [server("s1", ["10.0.0.5"])],
      [guest("g1", [nm("10.0.0.5")]), guest("g2", [nm("10.0.0.5")])]
    );
    expect(r.suggestions).toEqual([
      { serverId: "s1", guestIds: ["g1", "g2"], kind: "ambiguous" },
    ]);
  });

  it("skips guests linked elsewhere and missing guests", () => {
    const r = computeLinks(
      [server("s1", ["10.0.0.5"])],
      [
        guest("g1", [cfg("10.0.0.5")], { linkedServerId: "other" }),
        guest("g2", [cfg("10.0.0.5")], { missing: true }),
      ]
    );
    expect(r.autoLinks).toEqual([]);
    expect(r.suggestions).toEqual([]);
  });

  it("does not match a guest across no shared address", () => {
    const r = computeLinks(
      [server("s1", [])],
      [guest("g1", [cfg("10.0.0.5")])]
    );
    expect(r).toEqual({ autoLinks: [], suggestions: [], drift: [] });
  });

  it("suggests a move when the linked guest is missing and one other matches", () => {
    const r = computeLinks(
      [server("s1", ["10.0.0.5"], "g1")],
      [
        guest("g1", [cfg("10.0.0.5")], { missing: true, linkedServerId: "s1" }),
        guest("g2", [cfg("10.0.0.5")]),
      ]
    );
    expect(r.autoLinks).toEqual([]);
    expect(r.suggestions).toEqual([
      { serverId: "s1", guestIds: ["g2"], kind: "moved" },
    ]);
  });

  it("calls a single name-only match of a server whose guest is missing a guess, not a move", () => {
    const r = computeLinks(
      [server("s1", ["10.0.0.5"], "g1")],
      [
        guest("g1", [], { missing: true, linkedServerId: "s1" }),
        guest("g2", [nm("10.0.0.5")]),
      ]
    );
    expect(r.autoLinks).toEqual([]);
    expect(r.suggestions).toEqual([
      { serverId: "s1", guestIds: ["g2"], kind: "guessed" },
    ]);
  });

  it("does not suggest a move when several guests match", () => {
    const r = computeLinks(
      [server("s1", ["10.0.0.5"], "g1")],
      [
        guest("g1", [], { missing: true, linkedServerId: "s1" }),
        guest("g2", [cfg("10.0.0.5")]),
        guest("g3", [nm("10.0.0.5")]),
      ]
    );
    expect(r.suggestions).toEqual([
      { serverId: "s1", guestIds: ["g2", "g3"], kind: "ambiguous" },
    ]);
  });

  it("reports drift when no config address matches the server", () => {
    const r = computeLinks(
      [server("s1", ["10.0.0.5"], "g1")],
      [guest("g1", [cfg("10.0.0.9")], { linkedServerId: "s1" })]
    );
    expect(r.drift).toEqual([
      { serverId: "s1", guestId: "g1", configAddresses: ["10.0.0.9"] },
    ]);
  });

  it("reports no drift when a config address matches", () => {
    const r = computeLinks(
      [server("s1", ["10.0.0.5"], "g1")],
      [
        guest("g1", [cfg("10.0.0.9"), cfg("10.0.0.5")], {
          linkedServerId: "s1",
        }),
      ]
    );
    expect(r.drift).toEqual([]);
  });

  it("ignores guessed-only differences for drift", () => {
    const r = computeLinks(
      [server("s1", ["10.0.0.5"], "g1")],
      [guest("g1", [nm("10.0.0.9")], { linkedServerId: "s1" })]
    );
    expect(r.drift).toEqual([]);
  });

  it("keeps the same VMID on two connections as two guests", () => {
    const r = computeLinks(
      [server("s1", ["10.0.0.5"]), server("s2", ["10.9.0.5"])],
      [
        guest("g1", [cfg("10.0.0.5")], { connectionId: "c1" }),
        guest("g2", [cfg("10.9.0.5")], { connectionId: "c2" }),
      ]
    );
    expect(r.autoLinks).toEqual([
      { serverId: "s1", guestId: "g1" },
      { serverId: "s2", guestId: "g2" },
    ]);
  });

  it("does not auto-link when two servers config-match the same guest", () => {
    const r = computeLinks(
      [server("s1", ["10.0.0.5"]), server("s2", ["10.0.0.5"])],
      [guest("g1", [cfg("10.0.0.5")])]
    );
    expect(r.autoLinks).toEqual([]);
    expect(r.suggestions).toEqual([
      { serverId: "s1", guestIds: ["g1"], kind: "ambiguous" },
      { serverId: "s2", guestIds: ["g1"], kind: "ambiguous" },
    ]);
  });

  it("gives the same result when server and guest order are reversed", () => {
    const servers = [
      server("s1", ["10.0.0.5"]),
      server("s2", ["10.0.0.5"]),
      server("s3", ["10.0.0.7"]),
      server("s4", ["10.0.0.8"], "g9"),
    ];
    const guests = [
      guest("g1", [cfg("10.0.0.5")]),
      guest("g2", [nm("10.0.0.5")]),
      guest("g3", [cfg("10.0.0.7")]),
      guest("g4", [nm("10.0.0.8")]),
      guest("g9", [], { missing: true, linkedServerId: "s4" }),
    ];
    expect(computeLinks([...servers].reverse(), [...guests].reverse())).toEqual(
      computeLinks(servers, guests)
    );
  });

  it("ignores servers with no comparable addresses", () => {
    const r = computeLinks(
      [server("s1", [], "g1"), server("s2", [])],
      [guest("g1", [cfg("10.0.0.9")], { linkedServerId: "s1" })]
    );
    expect(r).toEqual({ autoLinks: [], suggestions: [], drift: [] });
  });

  it("never offers or auto-links a hidden guest, but keeps drift for a linked one", () => {
    const r = computeLinks(
      [server("s1", ["10.0.0.5"]), server("s2", ["10.0.0.7"], "g3")],
      [
        guest("g1", [cfg("10.0.0.5")], { hidden: true }),
        guest("g2", [nm("10.0.0.5")]),
        guest("g3", [cfg("10.0.0.8")], { hidden: true, linkedServerId: "s2" }),
      ]
    );
    expect(r).toEqual({
      autoLinks: [],
      suggestions: [{ serverId: "s1", guestIds: ["g2"], kind: "guessed" }],
      drift: [{ serverId: "s2", guestId: "g3", configAddresses: ["10.0.0.8"] }],
    });
  });
});
