import { describe, expect, it } from "vitest";
import { dbLocationOf } from "@/lib/db-restore/copies";

const SERVER = "0190a000-0000-7000-8000-000000000001";
const HOST = "0190a000-0000-7000-8000-0000000000aa";

describe("dbLocationOf", () => {
  it("uses the service name for a dedicated database", () => {
    for (const dbKind of ["container", "external", null] as const) {
      expect(
        dbLocationOf({
          serverId: SERVER,
          serviceName: "acme-pg",
          dbKind,
          databaseHostId: null,
        })
      ).toEqual({ serverId: SERVER, dbLocation: "service:acme-pg" });
    }
  });

  it("uses the database host for a shared database, whatever the service name", () => {
    const a = dbLocationOf({
      serverId: SERVER,
      serviceName: "acme-a",
      dbKind: "shared",
      databaseHostId: HOST,
    });
    const b = dbLocationOf({
      serverId: SERVER,
      serviceName: "acme-b",
      dbKind: "shared",
      databaseHostId: HOST,
    });
    expect(a).toEqual({ serverId: SERVER, dbLocation: `binding:${HOST}` });
    expect(b).toEqual(a);
  });

  it("refuses a shared database without a host", () => {
    expect(() =>
      dbLocationOf({
        serverId: SERVER,
        serviceName: "acme-a",
        dbKind: "shared",
        databaseHostId: null,
      })
    ).toThrow(/database host/);
  });
});
