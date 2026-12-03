import { beforeEach, describe, expect, it, vi } from "vitest";
import { DiskFullError } from "@/lib/disk/errors";
import { RemoteCommandError } from "@/lib/remote-command-error";

const SERVER_ID = "0197f3a0-1b2c-7def-8000-0123456789a3";

const progress = vi.hoisted(() => ({ failRun: vi.fn() }));
vi.mock("@/lib/run-progress", () => progress);

const rows = vi.hoisted(() => ({ server: [] as unknown[] }));
vi.mock("@/lib/db", () => ({
  db: {
    select: () => ({
      from: () => ({ where: () => ({ limit: async () => rows.server }) }),
    }),
  },
}));

const { failRunFrom } = await import("@/lib/jobs/fail-run");

const target = { serverId: SERVER_ID, host: "192.0.2.10" };

describe("failRunFrom", () => {
  beforeEach(() => {
    progress.failRun.mockReset();
    rows.server = [{ name: "ACME DB 1" }];
  });

  it("maps a full-disk command failure to a coded diskFull failure", async () => {
    const err = new RemoteCommandError(
      1,
      "",
      "pg_dump: error: could not write: No space left on device"
    );
    await failRunFrom("run-1", err, target);
    expect(progress.failRun).toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({
        code: "diskFull",
        params: { server: "ACME DB 1", host: "192.0.2.10" },
        message: expect.stringContaining("ACME DB 1"),
      }),
      {}
    );
  });

  it("falls back to the host when the server row is gone", async () => {
    rows.server = [];
    await failRunFrom(
      "run-1",
      new RemoteCommandError(1, "Msg 1105, Level 17, State 2", ""),
      target
    );
    expect(progress.failRun.mock.calls[0]?.[1].params).toEqual({
      server: "192.0.2.10",
      host: "192.0.2.10",
    });
  });

  it("keeps a DiskFullError's own params", async () => {
    const err = new DiskFullError({
      server: "S",
      host: "h",
      path: "/var/backups",
      freeBytes: 1,
      neededBytes: 2,
    });
    await failRunFrom("run-1", err);
    expect(progress.failRun).toHaveBeenCalledWith(
      "run-1",
      { message: err.message, code: "diskFull", params: err.params },
      {}
    );
  });

  it("leaves unrelated errors as a plain message", async () => {
    await failRunFrom(
      "run-1",
      new RemoteCommandError(1, "", "permission denied"),
      target
    );
    expect(progress.failRun).toHaveBeenCalledWith(
      "run-1",
      expect.stringContaining("permission denied"),
      {}
    );
  });

  it("passes options through", async () => {
    await failRunFrom("run-1", new Error("boom"), undefined, {
      onlyIfStarted: true,
    });
    expect(progress.failRun).toHaveBeenCalledWith("run-1", "boom", {
      onlyIfStarted: true,
    });
  });
});
