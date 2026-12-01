import { execFileSync, spawnSync } from "node:child_process";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import * as schema from "@/lib/db/schema";

// Activity rows of project create, edit and delete, written by the real
// service against a real Postgres (the local menara-postgres
// container, a scratch database migrated with `menara migrate`, dropped
// afterwards). The job queue and object storage are mocked.
//
//   PROJECT_ACTIVITY_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/project-activity-scratch.test.ts
const enabled = process.env.PROJECT_ACTIVITY_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "project_activity_scratch";

const session = vi.hoisted(() => ({ user: { id: "", role: "admin" } }));
const storage = vi.hoisted(() => ({ deleted: [] as string[] }));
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
vi.mock("@/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queue")>()),
  enqueue: async () => {},
}));
vi.mock("@/lib/storage", () => ({
  deleteObject: async (key: string) => {
    storage.deleted.push(key);
  },
}));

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

const ADMIN = "00000000-0000-7000-8000-00000000e001";
const RAKA = "00000000-0000-7000-8000-00000000e002";

describe.skipIf(!enabled)("project activity on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previousUrl: string | undefined;
  let groupId = "";

  const rowsFor = async (entityId: string) =>
    d
      .select()
      .from(schema.activityLog)
      .where(eq(schema.activityLog.entityId, entityId));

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
    await d
      .insert(schema.users)
      .values([
        { id: ADMIN, name: "Admin", email: "admin@example.com", role: "admin" },
      ]);
    groupId = one(
      await d
        .insert(schema.projectGroups)
        .values({ name: "Retail", rank: "a0" })
        .returning()
    ).id;
    session.user = { id: ADMIN, role: "admin" };
  });

  afterAll(async () => {
    await client?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  it("addProject records project.created with the group name", async () => {
    const { addProject } = await import("@/server/services/project-catalog");
    const res = await addProject({
      name: "ACME Shop",
      key: "ACME",
      groupId,
      description: "private notes",
    });
    expect(res.success).toBe(true);
    const id = (res as { data: { id: string } }).data.id;
    const created = (await rowsFor(id)).filter(
      (r) => r.action === "project.created"
    );
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({
      actorId: ADMIN,
      entityType: "project",
      data: { project: "ACME Shop", key: "ACME", group: "Retail" },
    });
    expect(JSON.stringify(created[0]?.data)).not.toContain("private notes");

    const plain = await addProject({ name: "Solo", key: "SOLO" });
    const soloId = (plain as { data: { id: string } }).data.id;
    const solo = (await rowsFor(soloId)).find(
      (r) => r.action === "project.created"
    );
    expect(solo?.data).toMatchObject({
      project: "Solo",
      key: "SOLO",
      group: "",
    });
  });

  it("addProject records nothing when the key is taken", async () => {
    const { addProject } = await import("@/server/services/project-catalog");
    const before = (await d.select().from(schema.activityLog)).length;
    const res = await addProject({ name: "Dup", key: "ACME" });
    expect(res.success).toBe(false);
    expect((await d.select().from(schema.activityLog)).length).toBe(before);
  });

  it("editProject records name and key before -> after and descriptionChanged", async () => {
    const { addProject, editProject } = await import(
      "@/server/services/project-catalog"
    );
    const created = await addProject({ name: "Edit Me", key: "EDIT" });
    const id = (created as { data: { id: string } }).data.id;
    const res = await editProject(id, {
      name: "Edited",
      key: "EDITED",
      description: "new secret-ish text",
    });
    expect(res.success).toBe(true);
    const edited = (await rowsFor(id)).filter(
      (r) => r.action === "project.edited"
    );
    expect(edited).toHaveLength(1);
    expect(edited[0]).toMatchObject({
      actorId: ADMIN,
      entityType: "project",
      data: {
        project: "Edited",
        changed: "name,key,description",
        nameFrom: "Edit Me",
        nameTo: "Edited",
        keyFrom: "EDIT",
        keyTo: "EDITED",
        descriptionChanged: "true",
      },
    });
    expect(JSON.stringify(edited[0]?.data)).not.toContain("secret-ish");
  });

  it("editProject skips project.edited for group-only and unchanged edits", async () => {
    const { addProject, editProject } = await import(
      "@/server/services/project-catalog"
    );
    const created = await addProject({ name: "Grouped", key: "GRP" });
    const id = (created as { data: { id: string } }).data.id;
    await editProject(id, { name: "Grouped", key: "GRP", groupId });
    await editProject(id, { name: "Grouped", key: "GRP", groupId });
    const actions = (await rowsFor(id)).map((r) => r.action).sort();
    expect(actions).toEqual(["project.created", "project.groupChanged"]);
  });

  it("removeProject records project.deleted with counts and names read first", async () => {
    const { addProject, removeProject } = await import(
      "@/server/services/project-catalog"
    );
    const created = await addProject({ name: "Doomed", key: "DOOM" });
    const id = (created as { data: { id: string } }).data.id;
    const envs = await d
      .insert(schema.environments)
      .values([
        { projectId: id, name: "Doomed dev", slug: "dev" },
        { projectId: id, name: "Doomed prod", slug: "prod" },
      ])
      .returning();
    await d.insert(schema.issues).values([
      { projectId: id, number: 1, title: "One", createdById: ADMIN },
      { projectId: id, number: 2, title: "Two", createdById: ADMIN },
      { projectId: id, number: 3, title: "Three", createdById: ADMIN },
    ]);
    await d.insert(schema.environmentVariables).values({
      environmentId: envs[0]?.id ?? "",
      name: "API_TOKEN",
      kind: "plain",
      value: "plain-value-123",
      escrow: true,
    });
    expect(
      (await removeProject(id, { confirmEscrowedDeletion: true })).success
    ).toBe(true);
    const rows = (await rowsFor(id)).filter(
      (r) => r.action === "project.deleted"
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorId: ADMIN,
      entityType: "project",
      data: {
        project: "Doomed",
        key: "DOOM",
        environmentCount: 2,
        environments: "Doomed dev, Doomed prod",
        issueCount: 3,
        confirmEscrowedDeletion: "true",
      },
    });
    expect(JSON.stringify(rows[0]?.data)).not.toContain("plain-value-123");
    const withVars = await d
      .select()
      .from(schema.activityLog)
      .where(eq(schema.activityLog.action, "environment.deletedWithVariables"));
    expect(withVars).toHaveLength(1);
  });

  it("removeProject writes a row for a project without variables, none when missing", async () => {
    const { addProject, removeProject } = await import(
      "@/server/services/project-catalog"
    );
    const created = await addProject({ name: "Bare", key: "BARE" });
    const id = (created as { data: { id: string } }).data.id;
    expect((await removeProject(id)).success).toBe(true);
    const rows = (await rowsFor(id)).filter(
      (r) => r.action === "project.deleted"
    );
    expect(rows[0]?.data).toMatchObject({
      project: "Bare",
      key: "BARE",
      environmentCount: 0,
      issueCount: 0,
    });
    expect(rows[0]?.data).not.toHaveProperty("confirmEscrowedDeletion");
    const again = await removeProject(id);
    expect(again.success).toBe(false);
    expect(
      (await rowsFor(id)).filter((r) => r.action === "project.deleted")
    ).toHaveLength(1);
  });
});
