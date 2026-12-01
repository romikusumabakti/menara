import { HTTPException } from "hono/http-exception";
import { describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
const query = vi.fn();
vi.mock("@/lib/db", () => ({ db: { select: query } }));

const { listActivityPageFor } = await import("@/server/services/activity");
const admin = { orgRole: "admin" as const };

describe("activity cursor", () => {
  it("rejects a tampered cursor instead of restarting the feed", async () => {
    for (const cursor of [
      "not-a-cursor",
      Buffer.from("yesterday|x").toString("base64url"),
      Buffer.from(
        "01/12/2026 10:00:00|01890a5d-ac96-774b-bcce-b302099a8057"
      ).toString("base64url"),
    ]) {
      const error = await listActivityPageFor(admin, { cursor }).catch(
        (e: unknown) => e
      );
      expect(error).toBeInstanceOf(HTTPException);
      expect((error as HTTPException).status).toBe(400);
    }
    expect(query).not.toHaveBeenCalled();
  });
});
