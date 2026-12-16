import { execFileSync, spawnSync } from "node:child_process";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { HTTPException } from "hono/http-exception";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "@/lib/db/schema";

// Environment favorites (server/services/environments.ts) against a real
// Postgres: favoriting is idempotent, lists in the order the person starred,
// refuses an environment the caller cannot read (no row written), hides an
// environment once the person loses its project, and goes with the
// environment's deletion. Same setup as issue-writes-scratch.test.ts: the
// local menara-postgres container, a scratch database migrated with
// `menara migrate` and dropped afterwards; no other database is touched.
//
//   FAVORITES_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/environment-favorites-scratch.test.ts
const enabled = process.env.FAVORITES_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "environment_favorites_scratch";

const session = vi.hoisted(() => ({
  user: { id: "", role: "admin" },
}));
vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/auth-session", () => {
  const current = async () => ({
    user: session.user,
    session: { signInMethod: "passkey" },
  });
  return { requireSession: current, getServerSession: current };
});

function psql(db: string, args: string[]) {
  return execFileSync(
    "podman",
    [
      "exec",
      CONTAINER,
      "psql",
      "-U",
      "postgres",
      "-d",
      db,
      "-q",
      "-v",
      "ON_ERROR_STOP=1",
      ...args,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
  );
}

function one<T>(rows: T[]): T {
  const [row] = rows;
  if (!row) throw new Error("expected a row");
  return row;
}

async function refusalStatus(call: Promise<unknown>) {
  try {
    await call;
  } catch (error) {
    if (error instanceof HTTPException) return error.status;
    throw error;
  }
  throw new Error("expected a refusal");
}

const ADMIN = "00000000-0000-7000-8000-00000000e001";
const MEMBER = "00000000-0000-7000-8000-00000000e002";
const OUTSIDER = "00000000-0000-7000-8000-00000000e003";
const MISSING = "00000000-0000-7000-8000-0000000000ff";

describe.skipIf(!enabled)("environment favorites on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previousUrl: string | undefined;
  const ids = { acme: "", beta: "", acmeDev: "", acmeProd: "", betaDev: "" };

  const as = (id: string, role: string) => {
    session.user = { id, role };
  };
  const rowsOf = async (userId: string, environmentId?: string) =>
    d
      .select()
      .from(schema.environmentFavorites)
      .where(
        environmentId
          ? and(
              eq(schema.environmentFavorites.userId, userId),
              eq(schema.environmentFavorites.environmentId, environmentId)
            )
          : eq(schema.environmentFavorites.userId, userId)
      );
  const scopeOf = async (id: string) => {
    const { accessScopeForUser } = await import("@/lib/access-scope");
    return accessScopeForUser(id);
  };

  beforeAll(async () => {
    const password = encodeURIComponent(
      execFileSync("podman", [
        "exec",
        CONTAINER,
        "printenv",
        "POSTGRES_PASSWORD",
      ])
        .toString()
        .trim()
    );
    const url = `postgres://postgres:${password}@127.0.0.1:5432/${DB_NAME}`;
    psql("postgres", [
      "-c",
      `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`,
      "-c",
      `CREATE DATABASE ${DB_NAME}`,
    ]);
    const result = spawnSync("bun", ["scripts/cli.ts", "migrate"], {
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        DATABASE_URL: url,
      },
    });
    if (result.status !== 0)
      throw new Error(`migrate failed: ${result.stderr}`);
    previousUrl = process.env.DATABASE_URL;
    process.env.DATABASE_URL = url;
    client = postgres(url, {
      max: 1,
      onnotice: () => {},
      connection: { TimeZone: "UTC" },
    });
    d = drizzle({ client });

    for (const [id, role] of [
      [ADMIN, "admin"],
      [MEMBER, "qa"],
      [OUTSIDER, "qa"],
    ] as const) {
      await d
        .insert(schema.users)
        .values({ id, name: id, email: `${id}@example.com`, role });
    }
    const project = async (key: string) =>
      one(
        await d.insert(schema.projects).values({ name: key, key }).returning()
      ).id;
    ids.acme = await project("ACME");
    ids.beta = await project("BETA");
    const env = async (projectId: string, name: string, slug: string) =>
      one(
        await d
          .insert(schema.environments)
          .values({ projectId, name, slug })
          .returning()
      ).id;
    ids.acmeDev = await env(ids.acme, "ACME dev", "dev");
    ids.acmeProd = await env(ids.acme, "ACME prod", "prod");
    ids.betaDev = await env(ids.beta, "BETA dev", "dev");
    await d
      .insert(schema.projectMembers)
      .values({ projectId: ids.acme, userId: MEMBER });
  });

  afterAll(async () => {
    await client?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  it("favorites an environment and lists it with its project", async () => {
    const { listFavoriteEnvironmentsFor, setEnvironmentFavoriteFor } =
      await import("@/server/services/environments");
    const scope = await scopeOf(MEMBER);
    expect(await setEnvironmentFavoriteFor(scope, ids.acmeDev, true)).toEqual({
      favorite: true,
    });
    const list = await listFavoriteEnvironmentsFor(scope);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      environmentId: ids.acmeDev,
      name: "ACME dev",
      slug: "dev",
      projectKey: "ACME",
      projectName: "ACME",
      kind: null,
    });
    expect(list[0]?.favoritedAt).toBeInstanceOf(Date);
  });

  it("favoriting twice keeps one row", async () => {
    const { setEnvironmentFavoriteFor } = await import(
      "@/server/services/environments"
    );
    const scope = await scopeOf(MEMBER);
    await setEnvironmentFavoriteFor(scope, ids.acmeDev, true);
    await setEnvironmentFavoriteFor(scope, ids.acmeDev, true);
    expect(await rowsOf(MEMBER, ids.acmeDev)).toHaveLength(1);
  });

  it("lists in the order the person starred, oldest first", async () => {
    const { listFavoriteEnvironmentsFor, setEnvironmentFavoriteFor } =
      await import("@/server/services/environments");
    const scope = await scopeOf(MEMBER);
    await setEnvironmentFavoriteFor(scope, ids.acmeProd, true);
    const list = await listFavoriteEnvironmentsFor(scope);
    expect(list.map((f) => f.environmentId)).toEqual([
      ids.acmeDev,
      ids.acmeProd,
    ]);
  });

  it("unfavorites, and unfavoriting what is not starred is a no-op", async () => {
    const { listFavoriteEnvironmentsFor, setEnvironmentFavoriteFor } =
      await import("@/server/services/environments");
    const scope = await scopeOf(MEMBER);
    expect(await setEnvironmentFavoriteFor(scope, ids.acmeProd, false)).toEqual(
      { favorite: false }
    );
    expect(await setEnvironmentFavoriteFor(scope, ids.acmeProd, false)).toEqual(
      { favorite: false }
    );
    expect(
      (await listFavoriteEnvironmentsFor(scope)).map((f) => f.environmentId)
    ).toEqual([ids.acmeDev]);
  });

  it("keeps favorites per person", async () => {
    const { listFavoriteEnvironmentsFor, setEnvironmentFavoriteFor } =
      await import("@/server/services/environments");
    const admin = await scopeOf(ADMIN);
    await setEnvironmentFavoriteFor(admin, ids.betaDev, true);
    expect(
      (await listFavoriteEnvironmentsFor(admin)).map((f) => f.environmentId)
    ).toEqual([ids.betaDev]);
    expect(
      (await listFavoriteEnvironmentsFor(await scopeOf(MEMBER))).map(
        (f) => f.environmentId
      )
    ).toEqual([ids.acmeDev]);
  });

  it("refuses an environment of a project the person cannot see, writing nothing", async () => {
    const { setEnvironmentFavoriteFor } = await import(
      "@/server/services/environments"
    );
    const scope = await scopeOf(MEMBER);
    expect(
      await refusalStatus(setEnvironmentFavoriteFor(scope, ids.betaDev, true))
    ).toBe(404);
    expect(await rowsOf(MEMBER, ids.betaDev)).toHaveLength(0);
    expect(
      await refusalStatus(setEnvironmentFavoriteFor(scope, MISSING, true))
    ).toBe(404);
  });

  it("an outsider cannot favorite the project's environment either", async () => {
    const { setEnvironmentFavoriteFor } = await import(
      "@/server/services/environments"
    );
    const scope = await scopeOf(OUTSIDER);
    expect(
      await refusalStatus(setEnvironmentFavoriteFor(scope, ids.acmeDev, true))
    ).toBe(404);
    expect(await rowsOf(OUTSIDER)).toHaveLength(0);
  });

  it("the session wrapper uses the caller's own scope", async () => {
    const { listFavoriteEnvironments } = await import(
      "@/server/services/environments"
    );
    as(MEMBER, "qa");
    expect(
      (await listFavoriteEnvironments()).map((f) => f.environmentId)
    ).toEqual([ids.acmeDev]);
  });

  it("an unreadable favorite is not listed once the person loses the project", async () => {
    const { listFavoriteEnvironmentsFor } = await import(
      "@/server/services/environments"
    );
    await d
      .delete(schema.projectMembers)
      .where(eq(schema.projectMembers.userId, MEMBER));
    expect(await rowsOf(MEMBER, ids.acmeDev)).toHaveLength(1);
    expect(await listFavoriteEnvironmentsFor(await scopeOf(MEMBER))).toEqual(
      []
    );
  });

  it("deleting the environment removes its favorites", async () => {
    await d
      .delete(schema.environments)
      .where(eq(schema.environments.id, ids.betaDev));
    expect(await rowsOf(ADMIN)).toHaveLength(0);
  });
});
