import { describe, expect, it } from "vitest";
import { matchServicesToTargets } from "@/lib/env/match-services";

const S1 = "server-1";
const S2 = "server-2";
const svc = (role: string, serverId: string, serviceName: string) => ({
  role,
  serverId,
  serviceName,
});
const tgt = (
  name: string,
  kind: "compose" | "jar" | "static",
  serverId: string,
  services: string[] = []
) => ({ name, kind, serverId, services });

describe("matchServicesToTargets", () => {
  it("attaches a compose target to every row it names", () => {
    const a = svc("backend", S1, "api");
    const b = svc("frontend", S1, "web");
    const t = tgt("stack", "compose", S1, ["api", "web"]);
    const { rows, unmatched } = matchServicesToTargets([a, b], [t]);
    expect(rows.map((r) => r.targets)).toEqual([[t], [t]]);
    expect(unmatched).toEqual([]);
  });

  it("does not match a service name on another server", () => {
    const a = svc("backend", S1, "api");
    const t = tgt("stack", "compose", S2, ["api"]);
    const { rows, unmatched } = matchServicesToTargets([a], [t]);
    expect(rows[0]?.targets).toEqual([]);
    expect(unmatched).toEqual([t]);
  });

  it("leaves a compose target with empty services unmatched", () => {
    const t = tgt("stack", "compose", S1, []);
    const { unmatched } = matchServicesToTargets(
      [svc("backend", S1, "api")],
      [t]
    );
    expect(unmatched).toEqual([t]);
  });

  it("matches jar to the only backend and static to the only frontend", () => {
    const be = svc("backend", S1, "api");
    const fe = svc("frontend", S1, "web");
    const j = tgt("jar", "jar", S1);
    const s = tgt("static", "static", S1);
    const { rows, unmatched } = matchServicesToTargets([be, fe], [j, s]);
    expect(rows[0]?.targets).toEqual([j]);
    expect(rows[1]?.targets).toEqual([s]);
    expect(unmatched).toEqual([]);
  });

  it("leaves a jar unmatched when backend candidates are ambiguous or elsewhere", () => {
    const j = tgt("jar", "jar", S1);
    const two = matchServicesToTargets(
      [svc("backend", S1, "a"), svc("backend", S1, "b")],
      [j]
    );
    expect(two.unmatched).toEqual([j]);
    const other = matchServicesToTargets([svc("backend", S2, "a")], [j]);
    expect(other.unmatched).toEqual([j]);
  });

  it("shows two targets claiming the same row on that row, hiding none", () => {
    const a = svc("backend", S1, "api");
    const t1 = tgt("one", "compose", S1, ["api"]);
    const t2 = tgt("two", "compose", S1, ["api"]);
    const { rows, unmatched } = matchServicesToTargets([a], [t1, t2]);
    expect(rows[0]?.targets).toEqual([t1, t2]);
    expect(unmatched).toEqual([]);
  });

  it("places every target at least once and keeps service rows without targets", () => {
    const services = [svc("db", S1, "pg"), svc("backend", S1, "api")];
    const targets = [
      tgt("a", "compose", S1, ["api"]),
      tgt("b", "compose", S2, ["x"]),
      tgt("c", "static", S1),
    ];
    const { rows, unmatched } = matchServicesToTargets(services, targets);
    expect(rows).toHaveLength(2);
    const placed = new Set([...rows.flatMap((r) => r.targets), ...unmatched]);
    expect(placed.size).toBe(targets.length);
  });

  it("handles no services and no targets", () => {
    expect(matchServicesToTargets([], [])).toEqual({ rows: [], unmatched: [] });
  });
});
