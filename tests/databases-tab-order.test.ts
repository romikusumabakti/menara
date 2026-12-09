import { describe, expect, it } from "vitest";
import { databasesTabOrder } from "@/web/routes/$locale/_app/-components/env/databases/databases-tab-order";

describe("databasesTabOrder", () => {
  it("puts Manage last", () => {
    expect(
      databasesTabOrder({ canBackup: true, canRestore: true, canQuery: true })
    ).toEqual(["backup", "restore", "data", "sql", "manage"]);
  });

  it("lands on Data when the role cannot back up or restore", () => {
    const order = databasesTabOrder({
      canBackup: false,
      canRestore: false,
      canQuery: true,
    });
    expect(order).toEqual(["data", "sql", "manage"]);
    expect(order[0]).toBe("data");
  });

  it("falls back to Manage alone", () => {
    expect(
      databasesTabOrder({
        canBackup: false,
        canRestore: false,
        canQuery: false,
      })
    ).toEqual(["manage"]);
  });

  it("shows Backup (the list) for backup alone", () => {
    expect(
      databasesTabOrder({ canBackup: true, canRestore: false, canQuery: false })
    ).toEqual(["backup", "manage"]);
  });
});
