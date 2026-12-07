import { beforeEach, describe, expect, it, vi } from "vitest";
import { CodedHTTPException } from "@/server/errors";

// The DB client's routes (server/routes/db-client.ts): every one needs a
// session, resolves the caller's scope and hands it to the Task 4 cores
// (…For(scope, …)) or the history and saved-query services, so the
// permission, environment rule, typed confirm and audit stay in one place.
// Runs record history through the core's onRecorded hook; coded refusals
// (dbClientBusy, dbClientConfirmRequired, teardownRunning) reach the client
// with their code and params; oversized bodies are refused by code before
// they are parsed; result cells are JSON-safe (bytes as hex, bigints and
// non-finite numbers as text).

const ENV_ID = "0197f3a0-1b2c-7def-8000-00000000e0e1";
const QUERY_ID = "0197f3a0-1b2c-7def-8000-00000000c0c1";
const DB = "acme_qa";

const state = vi.hoisted(() => ({ signedIn: true }));
const scope = vi.hoisted(() => ({
  userId: "0197f3a0-1b2c-7def-8000-0000000000u1",
  orgRole: "engineer",
  projectRoles: { "0197f3a0-1b2c-7def-8000-0000000000a1": "engineer" },
  seesAllProjects: false,
}));

vi.mock("@/lib/auth-session", async () => {
  const { HTTPException } = await import("hono/http-exception");
  const session = async () => {
    if (!state.signedIn) {
      throw new HTTPException(401, { message: "Unauthorized" });
    }
    return {
      user: { id: scope.userId, role: "engineer" },
      session: { signInMethod: "passkey" },
    };
  };
  return { requireSession: vi.fn(session), getServerSession: vi.fn(session) };
});
vi.mock("@/lib/access-scope", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  accessScopeFromSession: vi.fn(async () => scope),
}));

const cores = vi.hoisted(() => ({
  dbClientAccessFor: vi.fn(async () => ({
    level: "full",
    login: "full",
    elevated: false,
    engine: "postgres",
    database: "acme_qa",
  })),
  listObjectsFor: vi.fn(async () => ({ schemas: [], truncated: false })),
  runQueryFor: vi.fn(async (..._args: unknown[]) => ({
    runId: "run-1",
    results: [] as unknown[],
    inTransaction: false,
  })),
  cancelQueryFor: vi.fn(async () => ({ cancelled: true })),
  fetchMoreFor: vi.fn(async (..._args: unknown[]) => ({
    rows: [] as unknown[][],
    offset: 1000,
    truncatedCells: [],
    cursorId: null,
  })),
  applyEditsFor: vi.fn(async () => ({
    runId: "run-2",
    results: [],
    inTransaction: true,
  })),
  commitFor: vi.fn(async () => ({ inTransaction: false })),
  rollbackFor: vi.fn(async () => ({ inTransaction: false })),
  readTableFor: vi.fn(async (..._args: unknown[]) => ({
    columns: [] as unknown[],
    primaryKey: [] as string[],
    paging: "keyset",
    rows: [] as unknown[][],
    truncatedCells: [],
    next: null as unknown,
    inTransaction: false,
  })),
}));
vi.mock("@/server/services/db-client", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...cores,
}));

const queries = vi.hoisted(() => ({
  recordDbClientHistory: vi.fn(async () => {}),
  listHistoryFor: vi.fn(async () => ({ entries: [], nextBefore: null })),
  listSavedQueriesFor: vi.fn(async () => []),
  createSavedQueryFor: vi.fn(async () => ({ id: "q-1" })),
  updateSavedQueryFor: vi.fn(async () => ({ id: "q-1" })),
  deleteSavedQueryFor: vi.fn(async () => ({ id: "q-1" })),
}));
vi.mock("@/server/services/db-client-queries", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...queries,
}));

const { app } = await import("@/server/app");
const { RUN_BODY_LIMIT, EDITS_BODY_LIMIT, SMALL_BODY_LIMIT, TABLE_BODY_LIMIT } =
  await import("@/server/routes/db-client");

const send = (method: string, path: string, body?: unknown) =>
  app.request(`/api/db-client${path}`, {
    method,
    headers: { "Content-Type": "application/json" },
    ...(body === undefined
      ? {}
      : { body: typeof body === "string" ? body : JSON.stringify(body) }),
  });
const post = (path: string, body: unknown) => send("POST", path, body);
const get = (path: string) => send("GET", path);

beforeEach(() => {
  vi.clearAllMocks();
  state.signedIn = true;
});

describe("authentication", () => {
  it("refuses every route without a session, before any core", async () => {
    state.signedIn = false;
    const calls: [string, string, unknown?][] = [
      ["GET", `/access?environmentId=${ENV_ID}`],
      ["GET", `/objects?environmentId=${ENV_ID}&database=${DB}`],
      ["POST", "/run", { environmentId: ENV_ID, database: DB, script: "x" }],
      ["POST", "/cancel", { environmentId: ENV_ID, database: DB }],
      [
        "POST",
        "/more",
        { environmentId: ENV_ID, database: DB, cursorId: QUERY_ID },
      ],
      [
        "POST",
        "/edits/apply",
        { environmentId: ENV_ID, database: DB, edits: [] },
      ],
      ["POST", "/edits/commit", { environmentId: ENV_ID, database: DB }],
      ["POST", "/edits/rollback", { environmentId: ENV_ID, database: DB }],
      [
        "POST",
        "/table",
        { environmentId: ENV_ID, database: DB, schema: "app", table: "t" },
      ],
      ["GET", `/history?environmentId=${ENV_ID}&database=${DB}`],
      ["GET", `/saved-queries?environmentId=${ENV_ID}`],
      [
        "POST",
        "/saved-queries",
        { environmentId: ENV_ID, name: "n", text: "t", shared: false },
      ],
      ["PATCH", `/saved-queries/${QUERY_ID}`, { name: "n" }],
      ["DELETE", `/saved-queries/${QUERY_ID}`],
    ];
    for (const [method, path, body] of calls) {
      expect((await send(method, path, body)).status, path).toBe(401);
    }
    for (const fn of [...Object.values(cores), ...Object.values(queries)]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });
});

describe("runs", () => {
  it("runs through runQueryFor with the caller's scope and records history", async () => {
    const res = await post("/run", {
      environmentId: ENV_ID,
      database: DB,
      script: "select 1",
      confirmDatabase: DB,
    });
    expect(res.status).toBe(200);
    expect(cores.runQueryFor).toHaveBeenCalledWith(
      scope,
      ENV_ID,
      DB,
      "select 1",
      {
        confirmDatabase: DB,
        onRecorded: queries.recordDbClientHistory,
      }
    );
  });

  it("answers JSON-safe cells: bytes as hex, bigints and non-finite numbers as text", async () => {
    cores.runQueryFor.mockResolvedValueOnce({
      runId: "run-1",
      inTransaction: false,
      results: [
        {
          index: 0,
          kind: "read",
          start: 0,
          end: 8,
          batch: 0,
          columns: [{ name: "b", type: "bytea" }],
          rows: [
            [
              new Uint8Array([0, 15, 255]),
              12345678901234567890n,
              Number.POSITIVE_INFINITY,
              Number.NaN,
              new Date("2026-12-07T01:02:03.000Z"),
              "text",
              1.5,
              true,
              null,
            ],
          ],
          rowCount: 1,
          rowsAffected: null,
          truncated: false,
          truncatedBy: null,
          moreResultSets: false,
          durationMs: 3,
          cursorId: null,
          truncatedCells: [],
        },
      ],
    });
    const res = await post("/run", {
      environmentId: ENV_ID,
      database: DB,
      script: "select 1",
    });
    const body = (await res.json()) as {
      results: { rows: unknown[][] }[];
    };
    expect(body.results[0]?.rows[0]).toEqual([
      { bytes: "000fff" },
      "12345678901234567890",
      "Infinity",
      "NaN",
      "2026-12-07T01:02:03.000Z",
      "text",
      1.5,
      true,
      null,
    ]);
  });

  it("passes coded refusals through with their code and params", async () => {
    cores.runQueryFor.mockRejectedValueOnce(
      new CodedHTTPException(409, "dbClientConfirmRequired", "confirm", {
        database: DB,
        count: 1,
        statements: "0",
      })
    );
    const res = await post("/run", {
      environmentId: ENV_ID,
      database: DB,
      script: "drop table t",
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({
      code: "dbClientConfirmRequired",
      params: { database: DB, count: 1, statements: "0" },
    });

    cores.runQueryFor.mockRejectedValueOnce(
      new CodedHTTPException(409, "teardownRunning", "teardown")
    );
    const tearing = await post("/run", {
      environmentId: ENV_ID,
      database: DB,
      script: "select 1",
    });
    expect(tearing.status).toBe(409);
    expect(await tearing.json()).toMatchObject({ code: "teardownRunning" });
  });

  it("refuses a body past the run limit by code, before the core", async () => {
    const res = await post("/run", {
      environmentId: ENV_ID,
      database: DB,
      script: "x".repeat(RUN_BODY_LIMIT + 1),
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: "dbClientScriptTooLarge" });
    expect(cores.runQueryFor).not.toHaveBeenCalled();
  });

  it("leaves the script's length rule to the core (coded there)", async () => {
    cores.runQueryFor.mockRejectedValueOnce(
      new CodedHTTPException(413, "dbClientScriptTooLarge", "long", {
        max: 1_000_000,
      })
    );
    const res = await post("/run", {
      environmentId: ENV_ID,
      database: DB,
      script: "x".repeat(1_000_001),
    });
    expect(res.status).toBe(413);
    expect(cores.runQueryFor).toHaveBeenCalledOnce();
  });

  it("refuses a malformed request with the generic 400", async () => {
    expect(
      (await post("/run", { environmentId: "nope", database: DB, script: "" }))
        .status
    ).toBe(400);
    expect(
      (await post("/run", { environmentId: ENV_ID, database: "", script: "" }))
        .status
    ).toBe(400);
    expect(cores.runQueryFor).not.toHaveBeenCalled();
  });

  it("cancels and loads more through the cores", async () => {
    await post("/cancel", { environmentId: ENV_ID, database: DB });
    expect(cores.cancelQueryFor).toHaveBeenCalledWith(scope, ENV_ID, DB);

    cores.fetchMoreFor.mockResolvedValueOnce({
      rows: [[new Uint8Array([1]), 7n]],
      offset: 1000,
      truncatedCells: [],
      cursorId: null,
    });
    const more = await post("/more", {
      environmentId: ENV_ID,
      database: DB,
      cursorId: QUERY_ID,
    });
    expect(cores.fetchMoreFor).toHaveBeenCalledWith(
      scope,
      ENV_ID,
      DB,
      QUERY_ID
    );
    expect(((await more.json()) as { rows: unknown[][] }).rows).toEqual([
      [{ bytes: "01" }, "7"],
    ]);
  });

  it("reads the access and the object tree through the cores", async () => {
    const access = await get(`/access?environmentId=${ENV_ID}`);
    expect(access.status).toBe(200);
    expect(cores.dbClientAccessFor).toHaveBeenCalledWith(scope, ENV_ID);
    const objects = await get(
      `/objects?environmentId=${ENV_ID}&database=${DB}`
    );
    expect(objects.status).toBe(200);
    expect(cores.listObjectsFor).toHaveBeenCalledWith(scope, ENV_ID, DB);
  });
});

describe("grid edits", () => {
  const edit = {
    table: { schema: "public", name: "t" },
    op: "update",
    key: { id: 1 },
    values: { name: "x" },
  };

  it("applies, commits and rolls back through the cores", async () => {
    await post("/edits/apply", {
      environmentId: ENV_ID,
      database: DB,
      edits: [edit],
      confirmDatabase: DB,
    });
    expect(cores.applyEditsFor).toHaveBeenCalledWith(
      scope,
      ENV_ID,
      DB,
      [edit],
      {
        confirmDatabase: DB,
      }
    );
    await post("/edits/commit", { environmentId: ENV_ID, database: DB });
    expect(cores.commitFor).toHaveBeenCalledWith(scope, ENV_ID, DB);
    await post("/edits/rollback", { environmentId: ENV_ID, database: DB });
    expect(cores.rollbackFor).toHaveBeenCalledWith(scope, ENV_ID, DB);
  });

  it("leaves the edit count to the core, which refuses it by code", async () => {
    cores.applyEditsFor.mockRejectedValueOnce(
      new CodedHTTPException(422, "dbClientInvalidEdit", "count", {
        table: "",
        reason: "count",
      })
    );
    const res = await post("/edits/apply", {
      environmentId: ENV_ID,
      database: DB,
      edits: Array.from({ length: 1001 }, () => edit),
    });
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      code: "dbClientInvalidEdit",
      params: { reason: "count" },
    });
  });

  it("refuses a body past the edits limit by code, before the core", async () => {
    const res = await post("/edits/apply", {
      environmentId: ENV_ID,
      database: DB,
      edits: [{ ...edit, values: { name: "x".repeat(EDITS_BODY_LIMIT) } }],
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({
      code: "dbClientRequestTooLarge",
    });
    expect(cores.applyEditsFor).not.toHaveBeenCalled();
  });

  it("passes a missing transaction through coded", async () => {
    cores.commitFor.mockRejectedValueOnce(
      new CodedHTTPException(409, "dbClientNoTransaction", "none")
    );
    const res = await post("/edits/commit", {
      environmentId: ENV_ID,
      database: DB,
    });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "dbClientNoTransaction" });
  });
});

describe("small bodies", () => {
  it("refuses cancel, more, commit and rollback bodies past 16 KiB by code", async () => {
    expect(SMALL_BODY_LIMIT).toBe(16 * 1024);
    const pad = "x".repeat(SMALL_BODY_LIMIT);
    for (const path of [
      "/cancel",
      "/more",
      "/edits/commit",
      "/edits/rollback",
    ]) {
      const res = await post(path, {
        environmentId: ENV_ID,
        database: DB,
        cursorId: QUERY_ID,
        pad,
      });
      expect(res.status, path).toBe(413);
      expect(await res.json(), path).toMatchObject({
        code: "dbClientRequestTooLarge",
        params: { max: 16 },
      });
    }
    for (const fn of [
      cores.cancelQueryFor,
      cores.fetchMoreFor,
      cores.commitFor,
      cores.rollbackFor,
    ]) {
      expect(fn).not.toHaveBeenCalled();
    }
  });
});

describe("history and saved queries", () => {
  it("lists the caller's history through the scope core", async () => {
    await get(`/history?environmentId=${ENV_ID}&database=${DB}`);
    expect(queries.listHistoryFor).toHaveBeenCalledWith(
      scope,
      ENV_ID,
      DB,
      undefined
    );
    await get(
      `/history?environmentId=${ENV_ID}&database=${DB}&before=${QUERY_ID}`
    );
    expect(queries.listHistoryFor).toHaveBeenLastCalledWith(
      scope,
      ENV_ID,
      DB,
      QUERY_ID
    );
  });

  it("wires saved-query CRUD to the scope cores", async () => {
    await get(`/saved-queries?environmentId=${ENV_ID}`);
    expect(queries.listSavedQueriesFor).toHaveBeenCalledWith(scope, ENV_ID);

    const input = {
      environmentId: ENV_ID,
      database: DB,
      name: "Open orders",
      text: "select * from orders",
      shared: true,
    };
    await post("/saved-queries", input);
    expect(queries.createSavedQueryFor).toHaveBeenCalledWith(scope, input);

    await send("PATCH", `/saved-queries/${QUERY_ID}`, { shared: false });
    expect(queries.updateSavedQueryFor).toHaveBeenCalledWith(scope, QUERY_ID, {
      shared: false,
    });

    await send("DELETE", `/saved-queries/${QUERY_ID}`);
    expect(queries.deleteSavedQueryFor).toHaveBeenCalledWith(scope, QUERY_ID);
  });

  it("refuses a non-uuid saved-query id with the generic 400", async () => {
    expect((await send("DELETE", "/saved-queries/nope")).status).toBe(400);
    expect(queries.deleteSavedQueryFor).not.toHaveBeenCalled();
  });
});

describe("table reads (Data tab)", () => {
  const body = {
    environmentId: ENV_ID,
    database: DB,
    schema: "app",
    table: "items",
    limit: 100,
    after: { key: ["2026-01-02 03:04:05.123456", { bytes: "00ff" }] },
    sort: [{ column: "at", dir: "desc" }],
    filters: [
      { column: "label", op: "contains", value: "x" },
      { column: "note", op: "isNull" },
    ],
  };

  it("reads through readTableFor with the caller's scope and JSON-safe cells", async () => {
    cores.readTableFor.mockResolvedValueOnce({
      columns: [{ name: "k", type: "bytea", nullable: false }],
      primaryKey: ["k"],
      paging: "keyset",
      rows: [[new Uint8Array([1, 2]), 2n ** 70n]],
      truncatedCells: [],
      next: { key: [{ bytes: "0102" }] },
      inTransaction: true,
    });
    const res = await post("/table", body);
    expect(res.status).toBe(200);
    expect(cores.readTableFor).toHaveBeenCalledWith(scope, ENV_ID, DB, {
      schema: "app",
      table: "items",
      limit: 100,
      after: body.after,
      sort: body.sort,
      filters: body.filters,
    });
    expect(await res.json()).toMatchObject({
      rows: [[{ bytes: "0102" }, "1180591620717411303424"]],
      next: { key: [{ bytes: "0102" }] },
      inTransaction: true,
    });
  });

  it("leaves the operator and filter count to the core (coded there)", async () => {
    const res = await post("/table", {
      ...body,
      filters: Array.from({ length: 30 }, () => ({
        column: "a",
        op: "regex",
        value: "1",
      })),
    });
    expect(res.status).toBe(200);
  });

  it("passes coded refusals through", async () => {
    cores.readTableFor.mockRejectedValueOnce(
      new CodedHTTPException(422, "dbClientInvalidRead", "refused", {
        table: "app.items",
        reason: "unknownColumn",
        column: "x",
      })
    );
    const res = await post("/table", body);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({
      code: "dbClientInvalidRead",
      params: { reason: "unknownColumn", column: "x" },
    });
  });

  it("refuses a body past the table-read limit by code, before the core", async () => {
    const res = await post("/table", {
      ...body,
      filters: [{ column: "a", op: "eq", value: "x".repeat(TABLE_BODY_LIMIT) }],
    });
    expect(res.status).toBe(413);
    expect(await res.json()).toMatchObject({ code: "dbClientRequestTooLarge" });
    expect(cores.readTableFor).not.toHaveBeenCalled();
  });
});
