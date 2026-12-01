import { describe, expect, it } from "vitest";
import { changedFields } from "@/lib/activity-diff";

const before = {
  name: "ACME CI",
  host: "ci.example.com",
  port: 8000,
  enabled: true,
  token: "old-secret",
  note: null as string | null,
};

describe("changedFields", () => {
  it("returns {} when nothing changed", () => {
    expect(
      changedFields(
        before,
        { name: "ACME CI", port: 8000 },
        { show: ["name"], secret: ["token"] }
      )
    ).toEqual({});
  });

  it("ignores keys absent from after", () => {
    expect(
      changedFields(before, {}, { show: ["name"], secret: ["token"] })
    ).toEqual({});
  });

  it("lists changed keys and shows From/To for show fields only", () => {
    expect(
      changedFields(
        before,
        { name: "ACME CD", host: "cd.example.com", port: 9000 },
        { show: ["name", "port"], secret: [] }
      )
    ).toEqual({
      changed: "name,host,port",
      nameFrom: "ACME CI",
      nameTo: "ACME CD",
      portFrom: "8000",
      portTo: "9000",
    });
  });

  it("flags secret changes without leaking values", () => {
    const out = changedFields(
      before,
      { token: "new-secret" },
      { show: [], secret: ["token"] }
    );
    expect(out).toEqual({ changed: "token", tokenChanged: "true" });
    expect(JSON.stringify(out)).not.toContain("secret");
  });

  it("stringifies booleans and null", () => {
    expect(
      changedFields(
        before,
        { enabled: false, note: "x" },
        { show: ["enabled", "note"], secret: [] }
      )
    ).toEqual({
      changed: "enabled,note",
      enabledFrom: "true",
      enabledTo: "false",
      noteFrom: "",
      noteTo: "x",
    });
  });

  it("truncates values over 200 characters", () => {
    const out = changedFields(
      before,
      { name: "a".repeat(300) },
      { show: ["name"], secret: [] }
    );
    expect(out.nameTo).toBe(`${"a".repeat(200)}…`);
  });

  it("reports a key the before value lacks as changed", () => {
    const out = changedFields(
      { name: "ACME" } as Record<string, unknown>,
      { host: "ci.example.com" },
      { show: ["host"], secret: [] }
    );
    expect(out).toEqual({
      changed: "host",
      hostFrom: "",
      hostTo: "ci.example.com",
    });
  });

  it("ignores keys whose after value is undefined", () => {
    expect(
      changedFields(before, { name: undefined }, { show: ["name"], secret: [] })
    ).toEqual({});
  });

  it("treats null and undefined as equal", () => {
    expect(
      changedFields(
        { note: null } as Record<string, unknown>,
        { note: null },
        { show: ["note"], secret: [] }
      )
    ).toEqual({});
    expect(
      changedFields(
        {} as Record<string, unknown>,
        { note: null },
        { show: ["note"], secret: [] }
      )
    ).toEqual({});
  });
});
