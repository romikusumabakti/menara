import { beforeAll, describe, expect, it } from "vitest";

beforeAll(() => {
  process.env.SECRETS_KEY = Buffer.alloc(32, 7).toString("base64");
});

describe("secrets migration", () => {
  it("planEncryption skips null, empty and already-encrypted values", async () => {
    const { planEncryption } = await import("@/lib/secrets-migration");
    const { encryptSecret } = await import("@/lib/secrets");
    expect(
      planEncryption([
        { id: "1", value: null },
        { id: "2", value: "" },
        { id: "3", value: encryptSecret("x") },
      ])
    ).toEqual([]);
  });

  it("planEncryption encrypts plaintext and the result decrypts back", async () => {
    const { planEncryption } = await import("@/lib/secrets-migration");
    const { decryptSecret, isEncrypted } = await import("@/lib/secrets");
    const [change] = planEncryption([{ id: "1", value: "hunter2" }]) as [
      { id: string; from: string; to: string },
    ];
    expect(change.id).toBe("1");
    expect(change.from).toBe("hunter2");
    expect(isEncrypted(change.to)).toBe(true);
    expect(decryptSecret(change.to)).toBe("hunter2");
  });

  it('a plaintext value with a different "enc:" prefix (not enc:v1:) is encrypted, since isEncrypted only checks enc:v1:', async () => {
    const { planEncryption } = await import("@/lib/secrets-migration");
    const { isEncrypted, decryptSecret } = await import("@/lib/secrets");
    const value = "enc:v2:not-ours";
    expect(isEncrypted(value)).toBe(false);
    const plan = planEncryption([{ id: "1", value }]);
    expect(plan).toHaveLength(1);
    expect(decryptSecret(plan[0]?.to ?? "")).toBe(value);
  });

  it("running the plan on its own output yields no changes", async () => {
    const { planEncryption } = await import("@/lib/secrets-migration");
    const first = planEncryption([
      { id: "1", value: "a" },
      { id: "2", value: null },
    ]);
    expect(first).toHaveLength(1);
    expect(
      planEncryption(first.map((c) => ({ id: c.id, value: c.to })))
    ).toEqual([]);
  });

  it("SECRET_COLUMNS lists the swept columns with their id type", async () => {
    const { SECRET_COLUMNS } = await import("@/lib/secrets-migration");
    expect(SECRET_COLUMNS).toEqual([
      { table: "servers", column: "password", idType: "uuid" },
      { table: "environment_services", column: "db_password", idType: "uuid" },
      {
        table: "environment_services",
        column: "mock_time_api_key",
        idType: "uuid",
      },
      // The Assistant's read-only login (mssql, mysql).
      {
        table: "environment_services",
        column: "assistant_db_password",
        idType: "uuid",
      },
      // The DB client's full-access login.
      {
        table: "environment_services",
        column: "db_client_password",
        idType: "uuid",
      },
      // The DB client's data (DML-only) login.
      {
        table: "environment_services",
        column: "db_client_data_password",
        idType: "uuid",
      },
      { table: "s3_connections", column: "secret_key", idType: "uuid" },
      // One storage per environment: keyed by its environment id.
      {
        table: "environment_storage",
        column: "secret_key",
        keyColumn: "environment_id",
        idType: "uuid",
      },
      // The instance backup destination's own secret (single row, id 1).
      {
        table: "instance_settings",
        column: "backup_s3_secret_key",
        idType: "integer",
      },
    ]);
  });

  it("describeDbError never leaks the message, params or stack", async () => {
    const { describeDbError } = await import("@/lib/secrets-migration");
    class DrizzleQueryError extends Error {
      constructor(
        message: string,
        readonly cause: unknown
      ) {
        super(message);
      }
    }
    const secret = "s3cr3t-plaintext-value";
    const msg = `Failed query: UPDATE x\nparams: ${secret},id`;
    const withCode = new DrizzleQueryError(msg, { code: "23505" });
    const noCode = new DrizzleQueryError(msg, new Error(secret));
    for (const err of [withCode, noCode]) {
      const out = describeDbError(err);
      expect(out).not.toContain(secret);
      expect(out).not.toContain("params");
      expect(out).not.toContain("Failed query");
    }
    expect(describeDbError(withCode)).toBe("23505");
    expect(describeDbError(noCode)).toBe("DrizzleQueryError");
    expect(describeDbError("boom")).toBe("UnknownError");
  });

  it("countSecrets separates encrypted from plaintext", async () => {
    const { countSecrets } = await import("@/lib/secrets-migration");
    const { encryptSecret } = await import("@/lib/secrets");
    expect(
      countSecrets([
        { value: null },
        { value: "" },
        { value: "a" },
        { value: encryptSecret("b") },
      ])
    ).toEqual({ encrypted: 1, plaintext: 1 });
  });
});
