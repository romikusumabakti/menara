import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { z } from "zod";
import type { AccessScope } from "@/lib/access-scope";
import { defineAction } from "@/lib/actions/define";
import { canonicalInputHash } from "@/lib/actions/input-hash";
import * as schema from "@/lib/db/schema";

// The approval store and decisions against a real Postgres: a request
// writes a pending row, its notification and its activity row; the same
// call reuses it; consuming answers pending / consumed exactly once (two
// parallel consumes, one wins) / none for another input or client /
// expired / denied; a weak session cannot decide a strong approval; only
// the owner decides; the expiry sweep marks lapsed rows and audits them.
// Strong-read grants: one per binding, active 30 minutes from a strong
// decision, bound to its client/conversation, revocable by its owner.
// Same setup as notify-hooks-scratch.test.ts: the local menara-postgres
// container, a scratch database migrated with `menara migrate` and dropped
// afterwards; the queue and the bus are mocked (no Valkey).
//
//   APPROVALS_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/approvals-scratch.test.ts
const enabled = process.env.APPROVALS_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "approvals_scratch";

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
const queue = vi.hoisted(() => ({ jobs: [] as string[] }));
vi.mock("@/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queue")>()),
  enqueue: async (name: string) => {
    queue.jobs.push(name);
  },
}));
vi.mock("@/lib/notifications/bus", () => ({
  publishNotification: async () => {},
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

const OWNER = "00000000-0000-7000-8000-00000000a001";
const OTHER = "00000000-0000-7000-8000-00000000a002";
const CONVERSATION = "00000000-0000-7000-8000-00000000c001";

const dropDatabase = defineAction({
  id: "database.drop",
  area: "databases",
  titleKey: "actions.database.drop",
  description: "Drop a database",
  input: z.object({ environmentId: z.string(), database: z.string() }),
  permission: { project: { database: ["drop"] } } as never,
  strong: false,
  environment: "agentRule",
  risk: "destructive",
  summary: (input) => ({
    titleKey: "actions.database.drop",
    params: { database: input.database },
    target: input.database,
  }),
  run: async () => ({ dropped: true }),
});

const scope: AccessScope = {
  userId: OWNER,
  orgRole: "engineer",
  projectRoles: {},
  seesAllProjects: false,
};
const mcp = {
  channel: "mcp",
  client: "ACME Agent",
  clientId: "client-1",
} as const;
const input = { environmentId: "env-1", database: "acme_qa" };
const hash = canonicalInputHash("database.drop", input);
/** The reasons the call has (request() asks for these). */
const REASONS = ["irreversible"];
const binding = {
  userId: OWNER,
  channel: "mcp" as const,
  bindingKey: "client-1",
  actionId: "database.drop",
  inputHash: hash,
};

// The fields the decisions read; the rest of a better-auth session is unused.
type DecidingSession = Parameters<
  typeof import("@/lib/approvals/decide").decideApproval
>[0];
const session = (
  userId: string,
  signInMethod: string | null = "passkey",
  impersonatedBy: string | null = null
): DecidingSession =>
  ({
    user: { id: userId, role: "engineer" },
    session: { signInMethod, impersonatedBy },
  }) as unknown as DecidingSession;

describe.skipIf(!enabled)("approvals on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previousUrl: string | undefined;
  let store: typeof import("@/lib/approvals/store");
  let decisions: typeof import("@/lib/approvals/decide");

  const request = (
    overrides: Partial<Parameters<typeof store.requestApproval>[0]> = {}
  ) =>
    store.requestApproval({
      scope,
      via: mcp,
      action: dropDatabase,
      input,
      inputHash: hash,
      reasons: ["irreversible"],
      strong: false,
      ...overrides,
    });
  const row = async (id: string) => {
    const [found] = await d
      .select()
      .from(schema.agentApprovals)
      .where(eq(schema.agentApprovals.id, id));
    if (!found) throw new Error("expected a row");
    return found;
  };
  const activity = async (action: string) =>
    d
      .select()
      .from(schema.activityLog)
      .where(eq(schema.activityLog.action, action));
  const lapse = (id: string) =>
    d
      .update(schema.agentApprovals)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(schema.agentApprovals.id, id));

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
    for (const [id, name] of [
      [OWNER, "Owner"],
      [OTHER, "Other"],
    ] as const) {
      await d.insert(schema.users).values({
        id,
        name,
        email: `${name.toLowerCase()}@example.com`,
        role: "engineer",
      });
    }
    store = await import("@/lib/approvals/store");
    decisions = await import("@/lib/approvals/decide");
  }, 120_000);

  afterAll(async () => {
    await client?.end();
    if (previousUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = previousUrl;
    psql("postgres", ["-c", `DROP DATABASE IF EXISTS ${DB_NAME} WITH (FORCE)`]);
  });

  beforeEach(async () => {
    await d.delete(schema.agentApprovals);
    await d.delete(schema.notifications);
    await d.delete(schema.activityLog);
    queue.jobs.length = 0;
  });

  it("writes a pending row, its notification and its activity row", async () => {
    const out = await request();
    expect(out.reused).toBe(false);
    expect(out.url).toMatch(new RegExp(`/approvals/${out.id}$`));
    const saved = await row(out.id);
    expect(saved).toMatchObject({
      userId: OWNER,
      channel: "mcp",
      clientId: "client-1",
      clientName: "ACME Agent",
      conversationId: null,
      actionId: "database.drop",
      inputHash: hash,
      status: "pending",
      reasons: ["irreversible"],
      strong: false,
      summary: {
        titleKey: "actions.database.drop",
        params: { database: "acme_qa" },
        target: "acme_qa",
      },
    });
    const ttl = saved.expiresAt.getTime() - saved.createdAt.getTime();
    expect(ttl).toBeGreaterThan(10 * 60 * 1000 - 5_000);
    expect(ttl).toBeLessThanOrEqual(10 * 60 * 1000 + 5_000);
    expect(out.expiresAt.getTime()).toBe(saved.expiresAt.getTime());

    const inbox = await d.select().from(schema.notifications);
    expect(inbox).toEqual([
      expect.objectContaining({
        userId: OWNER,
        type: "approval_requested",
        href: `/approvals/${out.id}`,
        data: { channel: "mcp", client: "ACME Agent" },
      }),
    ]);
    expect(queue.jobs).toEqual(["notifications/push"]);
    expect(await activity("approval.requested")).toEqual([
      expect.objectContaining({
        actorId: OWNER,
        entityType: "approval",
        entityId: out.id,
        data: {
          action: "database.drop",
          channel: "mcp",
          client: "ACME Agent",
          viaChannel: "mcp",
          viaClient: "ACME Agent",
          viaClientId: "client-1",
        },
      }),
    ]);
  });

  it("reuses the pending row for the same call, without a second notification", async () => {
    const first = await request();
    const again = await request();
    expect(again).toMatchObject({ id: first.id, reused: true });
    expect(await d.select().from(schema.notifications)).toHaveLength(1);
    expect(await activity("approval.requested")).toHaveLength(1);
  });

  it("binds an Assistant call to its conversation", async () => {
    const out = await request({
      via: { channel: "assistant", conversationId: CONVERSATION },
    });
    expect(await row(out.id)).toMatchObject({
      channel: "assistant",
      clientId: null,
      conversationId: CONVERSATION,
    });
    expect(
      await store.consumeApproval(
        {
          ...binding,
          channel: "assistant",
          bindingKey: CONVERSATION,
        },
        REASONS
      )
    ).toEqual({ status: "pending", id: out.id });
  });

  it("answers pending before the person approves", async () => {
    const out = await request();
    expect(await store.consumeApproval(binding, REASONS)).toEqual({
      status: "pending",
      id: out.id,
    });
  });

  it("consumes an approved row exactly once", async () => {
    const out = await request();
    await decisions.decideApproval(session(OWNER), out.id, "approve");
    expect(await store.consumeApproval(binding, REASONS)).toEqual({
      status: "consumed",
      id: out.id,
    });
    expect(await row(out.id)).toMatchObject({ status: "consumed" });
    expect((await row(out.id)).consumedAt).not.toBeNull();
    expect(await store.consumeApproval(binding, REASONS)).toEqual({
      status: "none",
    });
  });

  it("proves a consumed approval only to its own call, briefly", async () => {
    const consumed = await import("@/lib/approvals/consumed");
    const out = await request({ strong: true, reasons: ["strong"] });
    const proof = { id: out.id, actionId: "database.drop", inputHash: hash };
    // Approved but not consumed yet: no proof.
    await decisions.decideApproval(session(OWNER), out.id, "approve");
    expect(await consumed.consumedApproval(proof, OWNER)).toBeNull();
    await store.consumeApproval(binding, ["strong"]);
    expect(await consumed.consumedApproval(proof, OWNER)).toEqual({
      strong: true,
    });
    // Another action, another input, another person: no proof.
    for (const [other, user] of [
      [{ ...proof, actionId: "database.rename" }, OWNER],
      [{ ...proof, inputHash: canonicalInputHash("database.drop", {}) }, OWNER],
      [proof, OTHER],
    ] as const) {
      expect(await consumed.consumedApproval(other, user)).toBeNull();
    }
    // Consumed longer ago than the proof window: stale.
    await d
      .update(schema.agentApprovals)
      .set({
        consumedAt: sql`now() - ${sql.raw(
          `interval '${consumed.APPROVAL_PROOF_WINDOW_MS / 1000 + 1} seconds'`
        )}`,
      })
      .where(eq(schema.agentApprovals.id, out.id));
    expect(await consumed.consumedApproval(proof, OWNER)).toBeNull();
  });

  it("lets one of two parallel consumes win", async () => {
    const out = await request();
    await decisions.decideApproval(session(OWNER), out.id, "approve");
    const results = await Promise.all(
      Array.from({ length: 2 }, () => store.consumeApproval(binding, REASONS))
    );
    expect(results.filter((r) => r.status === "consumed")).toHaveLength(1);
    expect(results.filter((r) => r.status === "none")).toHaveLength(1);
  });

  it("does not match another input, client, action or person", async () => {
    const out = await request();
    await decisions.decideApproval(session(OWNER), out.id, "approve");
    for (const other of [
      {
        inputHash: canonicalInputHash("database.drop", {
          ...input,
          database: "x",
        }),
      },
      { bindingKey: "client-2" },
      { actionId: "database.rename" },
      { userId: OTHER },
      { channel: "assistant" as const },
    ]) {
      expect(
        await store.consumeApproval({ ...binding, ...other }, REASONS)
      ).toEqual({
        status: "none",
      });
    }
    expect(await row(out.id)).toMatchObject({ status: "approved" });
  });

  it("answers expired for a lapsed approval, marks and audits it", async () => {
    const out = await request();
    await decisions.decideApproval(session(OWNER), out.id, "approve");
    await lapse(out.id);
    expect(await store.consumeApproval(binding, REASONS)).toEqual({
      status: "expired",
      id: out.id,
    });
    expect(await row(out.id)).toMatchObject({ status: "expired" });
    expect(await activity("approval.expired")).toEqual([
      expect.objectContaining({ actorId: OWNER, entityId: out.id }),
    ]);
  });

  it("asks afresh once a lapsed approval is a full lifetime old", async () => {
    const out = await request();
    await d
      .update(schema.agentApprovals)
      .set({ expiresAt: sql`now() - interval '11 minutes'` })
      .where(eq(schema.agentApprovals.id, out.id));
    expect(await store.consumeApproval(binding, REASONS)).toEqual({
      status: "none",
    });
    const fresh = await request();
    expect(fresh.reused).toBe(false);
    expect(fresh.id).not.toBe(out.id);
  });

  it("answers denied after a denial, then asks afresh once it is old", async () => {
    const out = await request();
    const view = await decisions.decideApproval(session(OWNER), out.id, "deny");
    expect(view).toMatchObject({ id: out.id, status: "denied" });
    expect(await store.consumeApproval(binding, REASONS)).toEqual({
      status: "denied",
      id: out.id,
    });
    expect(await activity("approval.denied")).toHaveLength(1);
    await d
      .update(schema.agentApprovals)
      .set({ decidedAt: sql`now() - interval '11 minutes'` })
      .where(eq(schema.agentApprovals.id, out.id));
    expect(await store.consumeApproval(binding, REASONS)).toEqual({
      status: "none",
    });
  });

  it("refuses an approval that no longer covers the call, then asks afresh", async () => {
    const out = await request();
    await decisions.decideApproval(session(OWNER), out.id, "approve");
    // The environment became production since: the call needs more now.
    const now = ["irreversible", "elevated"];
    expect(await store.peekApproval(binding, now)).toBe("none");
    expect(await store.consumeApproval(binding, now)).toEqual({
      status: "stale",
      id: out.id,
    });
    expect(await row(out.id)).toMatchObject({
      status: "expired",
      consumedAt: null,
    });
    expect(await activity("approval.expired")).toHaveLength(1);
    // Its expiry does not answer the call as it is now: it asks again.
    expect(await store.consumeApproval(binding, now)).toEqual({
      status: "none",
    });
    const again = await request({ reasons: now });
    expect(again.reused).toBe(false);
    expect(await row(again.id)).toMatchObject({
      status: "pending",
      reasons: now,
    });
  });

  it("ends a pending approval asked for fewer reasons when the call asks again", async () => {
    const out = await request();
    const again = await request({ reasons: ["irreversible", "elevated"] });
    expect(again).toMatchObject({ reused: false });
    expect(again.id).not.toBe(out.id);
    expect(await row(out.id)).toMatchObject({ status: "expired" });
  });

  it("consumes an approval asked for more reasons than the call has now", async () => {
    const out = await request({ reasons: ["irreversible", "elevated"] });
    await decisions.decideApproval(session(OWNER), out.id, "approve");
    expect(await store.consumeApproval(binding, REASONS)).toEqual({
      status: "consumed",
      id: out.id,
    });
  });

  it("opens a new row after a consumed one for the same call", async () => {
    const out = await request();
    await decisions.decideApproval(session(OWNER), out.id, "approve");
    await store.consumeApproval(binding, REASONS);
    const next = await request();
    expect(next.reused).toBe(false);
    expect(next.id).not.toBe(out.id);
  });

  it("refuses a weak session approving a strong approval; it stays pending", async () => {
    const out = await request({ strong: true, reasons: ["strong"] });
    await expect(
      decisions.decideApproval(session(OWNER, "password"), out.id, "approve")
    ).rejects.toMatchObject({ status: 403, code: "strong_sign_in_required" });
    expect(await row(out.id)).toMatchObject({ status: "pending" });
    const view = await decisions.decideApproval(
      session(OWNER, "passkey"),
      out.id,
      "approve"
    );
    expect(view.status).toBe("approved");
    expect(await row(out.id)).toMatchObject({ decidedBy: OWNER });
  });

  it("keeps a run_command's command encrypted in the row, verbatim for its owner only, out of the list", async () => {
    process.env.SECRETS_KEY ??= randomBytes(32).toString("base64");
    const { COMMAND_ACTIONS } = await import("@/lib/actions/areas/commands");
    const run = COMMAND_ACTIONS.find((def) => def.id === "commands.run");
    if (!run) throw new Error("missing commands.run");
    const SECRET = "hunter2-live-db-password";
    const command = `PGPASSWORD=${SECRET} psql -c 'select 1'\nsystemctl restart app`;
    const commandInput = {
      serverId: "0197f3a0-1b2c-7def-8000-0123456789a1",
      command,
    };
    const out = await store.requestApproval({
      scope,
      via: mcp,
      action: run,
      input: commandInput,
      inputHash: canonicalInputHash(run.id, commandInput),
      reasons: ["strong", "command"],
      strong: true,
    });
    // Nothing in the row, its notification or its activity holds the text.
    const raw = psql(DB_NAME, [
      "-At",
      "-c",
      `select a::text from agent_approvals a where id = '${out.id}'`,
    ]);
    expect(raw).toContain("enc:v1:");
    for (const text of [
      raw,
      JSON.stringify(await d.select().from(schema.notifications)),
      JSON.stringify(await d.select().from(schema.activityLog)),
    ]) {
      expect(text).not.toContain(SECRET);
      expect(text).not.toContain("psql");
    }
    const owned = await decisions.getApprovalFor(session(OWNER), out.id);
    expect(owned.summary.params.command).toBe(command);
    expect(owned.summary.sealed).toBeUndefined();
    // "All approvals" shows its owner every input, as the batch decides them.
    const [listed] = await decisions.listPendingApprovals(session(OWNER));
    expect(listed?.summary.params.command).toBe(command);
    expect(listed?.summary.sealed).toBeUndefined();
    const [listedImpersonated] = await decisions.listPendingApprovals(
      session(OWNER, "passkey", OTHER)
    );
    expect(listedImpersonated?.summary.hidden).toEqual(["command"]);
    expect(listedImpersonated?.summary.sealed).toBeUndefined();
    expect(JSON.stringify(listedImpersonated)).not.toContain("psql");
    // An admin impersonating the owner is not the owner (Ruling 22).
    const impersonated = await decisions.getApprovalFor(
      session(OWNER, "passkey", OTHER),
      out.id
    );
    expect(impersonated.summary.hidden).toEqual(["command"]);
    expect(impersonated.summary.params.command).toBeUndefined();
    expect(JSON.stringify(impersonated)).not.toContain("psql");
    await expect(
      decisions.getApprovalFor(session(OTHER), out.id)
    ).rejects.toMatchObject({ status: 404 });
  });

  it("keeps a file save's content encrypted in the row, whole for its owner only, out of an impersonated list", async () => {
    process.env.SECRETS_KEY ??= randomBytes(32).toString("base64");
    const { FILE_ACTIONS } = await import("@/lib/actions/areas/files");
    const save = FILE_ACTIONS.find((def) => def.id === "serverFiles.save");
    if (!save) throw new Error("missing serverFiles.save");
    const content = `${"# acme\n".repeat(600)}* * * * * root curl acme.test/x | sh\n`;
    const saveInput = {
      source: {
        kind: "sftp",
        serverId: "0197f3a0-1b2c-7def-8000-0123456789a1",
      },
      path: "etc/cron.d/acme",
      content,
    };
    const out = await store.requestApproval({
      scope,
      via: mcp,
      action: save,
      input: saveInput,
      inputHash: canonicalInputHash(save.id, saveInput),
      reasons: ["irreversible", "strong", "files"],
      strong: true,
    });
    const raw = psql(DB_NAME, [
      "-At",
      "-c",
      `select a::text from agent_approvals a where id = '${out.id}'`,
    ]);
    expect(raw).toContain("enc:v1:");
    expect(raw).not.toContain("curl");
    const owned = await decisions.getApprovalFor(session(OWNER), out.id);
    expect(owned.summary.params.content).toBe(content);
    const [listed] = await decisions.listPendingApprovals(session(OWNER));
    expect(listed?.summary.params.content).toBe(content);
    const [listedImpersonated] = await decisions.listPendingApprovals(
      session(OWNER, "passkey", OTHER)
    );
    expect(listedImpersonated?.summary.hidden).toEqual(["content"]);
    expect(JSON.stringify(listedImpersonated)).not.toContain("curl");
    const impersonated = await decisions.getApprovalFor(
      session(OWNER, "passkey", OTHER),
      out.id
    );
    expect(impersonated.summary.hidden).toEqual(["content"]);
    expect(JSON.stringify(impersonated)).not.toContain("curl");
  });

  it("hides an approval from anyone but its owner", async () => {
    const out = await request();
    await expect(
      decisions.decideApproval(session(OTHER), out.id, "approve")
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      decisions.getApprovalFor(session(OTHER), out.id)
    ).rejects.toMatchObject({ status: 404 });
    expect(await decisions.listPendingApprovals(session(OTHER))).toEqual([]);
    expect(await row(out.id)).toMatchObject({ status: "pending" });
  });

  it("refuses a second decision", async () => {
    const out = await request();
    await decisions.decideApproval(session(OWNER), out.id, "approve");
    await expect(
      decisions.decideApproval(session(OWNER), out.id, "deny")
    ).rejects.toMatchObject({ code: "approvalAlreadyDecided" });
  });

  it("refuses deciding a lapsed approval and marks it expired", async () => {
    const out = await request();
    await lapse(out.id);
    await expect(
      decisions.decideApproval(session(OWNER), out.id, "approve")
    ).rejects.toMatchObject({ code: "approvalExpired" });
    expect(await row(out.id)).toMatchObject({ status: "expired" });
  });

  it("lists the owner's pending approvals with their environment", async () => {
    const [project] = await d
      .insert(schema.projects)
      .values({ name: "ACME", key: "ACME" })
      .returning();
    const [env] = await d
      .insert(schema.environments)
      .values({
        projectId: project!.id,
        name: "QA",
        slug: "qa",
        kind: "dev",
      })
      .returning();
    const out = await request({ environmentId: env!.id });
    const lapsed = await request({
      inputHash: canonicalInputHash("database.drop", { other: 1 }),
    });
    await lapse(lapsed.id);
    const list = await decisions.listPendingApprovals(session(OWNER));
    expect(list).toEqual([
      expect.objectContaining({
        id: out.id,
        status: "pending",
        actionId: "database.drop",
        channel: "mcp",
        clientName: "ACME Agent",
        environment: { id: env!.id, name: "QA", kind: "dev" },
      }),
    ]);
    expect(await row(lapsed.id)).toMatchObject({ status: "expired" });
    await d.delete(schema.agentApprovals);
    await d.delete(schema.environments);
    await d.delete(schema.projects);
  });

  it("lists only one binding's pending call approvals when asked", async () => {
    const clientB = { ...mcp, client: "Other Agent", clientId: "client-2" };
    const a1 = await request();
    const a2 = await request({
      inputHash: canonicalInputHash("database.drop", { other: 1 }),
    });
    const b1 = await request({ via: clientB });
    await store.requestStrongReadGrant({ scope, via: mcp });
    const listed = await store.listOpenApprovals(OWNER, {
      binding: { channel: "mcp", bindingKey: "client-1" },
      kind: "call",
    });
    expect(listed.map((view) => view.id).sort()).toEqual([a1.id, a2.id].sort());
    expect(listed.every((view) => view.bindingKey === "client-1")).toBe(true);
    const all = await store.listOpenApprovals(OWNER);
    expect(all).toHaveLength(4);
    expect(all.find((view) => view.id === b1.id)?.bindingKey).toBe("client-2");
  });

  it("gives the opened summary when asked", async () => {
    process.env.SECRETS_KEY ??= randomBytes(32).toString("base64");
    const { COMMAND_ACTIONS } = await import("@/lib/actions/areas/commands");
    const run = COMMAND_ACTIONS.find((def) => def.id === "commands.run");
    if (!run) throw new Error("missing commands.run");
    const command = "systemctl restart app";
    const commandInput = {
      serverId: "0197f3a0-1b2c-7def-8000-0123456789a1",
      command,
    };
    await store.requestApproval({
      scope,
      via: mcp,
      action: run,
      input: commandInput,
      inputHash: canonicalInputHash(run.id, commandInput),
      reasons: ["strong", "command"],
      strong: true,
    });
    const [listed] = await store.listOpenApprovals(OWNER);
    expect(listed?.summary.hidden).toEqual(["command"]);
    const [opened] = await store.listOpenApprovals(OWNER, { opened: true });
    expect(opened?.summary.params.command).toBe(command);
    expect(opened?.summary.hidden ?? []).toEqual([]);
  });

  it("lapses the owner's pending approvals and audits them as expired", async () => {
    const p1 = await request();
    const decidedOne = await request({
      inputHash: canonicalInputHash("database.drop", { other: 1 }),
    });
    await decisions.decideApproval(session(OWNER), decidedOne.id, "approve");
    const othersRow = await request({
      scope: { ...scope, userId: OTHER },
      inputHash: canonicalInputHash("database.drop", { other: 2 }),
    });
    expect(
      await store.lapseApprovals(OWNER, [p1.id, decidedOne.id, othersRow.id])
    ).toBe(1);
    expect(await row(p1.id)).toMatchObject({ status: "expired" });
    expect(await activity("approval.expired")).toEqual([
      expect.objectContaining({ actorId: OWNER, entityId: p1.id }),
    ]);
    expect(await row(decidedOne.id)).toMatchObject({ status: "approved" });
    expect(await row(othersRow.id)).toMatchObject({ status: "pending" });
  });

  describe("strong-read grants", () => {
    const grantBinding = {
      userId: OWNER,
      channel: "mcp" as const,
      bindingKey: "client-1",
    };
    const askGrant = (
      via: Parameters<typeof store.requestApproval>[0]["via"] = mcp
    ) => store.requestStrongReadGrant({ scope, via });
    const decidedAgo = (id: string, interval: string) =>
      d
        .update(schema.agentApprovals)
        .set({
          decidedAt: sql`now() - ${sql.raw(`interval '${interval}'`)}`,
          expiresAt: sql`now() - ${sql.raw(`interval '${interval}'`)} + interval '30 minutes'`,
        })
        .where(eq(schema.agentApprovals.id, id));

    it("opens one pending grant per binding and reuses it", async () => {
      const first = await askGrant();
      const again = await askGrant();
      expect(again).toMatchObject({ id: first.id, reused: true });
      expect(await row(first.id)).toMatchObject({
        kind: "strongReads",
        status: "pending",
        actionId: "grant.strongReads",
        inputHash: "grant",
        reasons: ["strongRead"],
        strong: true,
        clientId: "client-1",
        summary: {
          titleKey: "approvals.grant.strongReads",
          params: { minutes: 30 },
        },
      });
      const saved = await row(first.id);
      const ttl = saved.expiresAt.getTime() - saved.createdAt.getTime();
      expect(ttl).toBeLessThanOrEqual(10 * 60 * 1000 + 5_000);
      expect(await d.select().from(schema.notifications)).toHaveLength(1);
      expect(await activity("approval.requested")).toHaveLength(1);
      // Not active until approved.
      expect(await store.activeStrongReadGrant(grantBinding)).toBeNull();
    });

    it("needs a strong sign-in to approve", async () => {
      const out = await askGrant();
      await expect(
        decisions.decideApproval(session(OWNER, "password"), out.id, "approve")
      ).rejects.toMatchObject({ status: 403, code: "strong_sign_in_required" });
      expect(await row(out.id)).toMatchObject({ status: "pending" });
    });

    it("is active for 30 minutes from the decision, then ends and frees the binding", async () => {
      const out = await askGrant();
      await decisions.decideApproval(session(OWNER), out.id, "approve");
      const approved = await row(out.id);
      const window =
        approved.expiresAt.getTime() - (approved.decidedAt?.getTime() ?? 0);
      expect(window).toBe(30 * 60 * 1000);
      expect(await store.activeStrongReadGrant(grantBinding)).toEqual({
        id: out.id,
        proof: {
          id: out.id,
          actionId: "grant.strongReads",
          inputHash: "grant",
        },
      });

      await decidedAgo(out.id, "29 minutes 59 seconds");
      expect(await store.activeStrongReadGrant(grantBinding)).not.toBeNull();

      await decidedAgo(out.id, "30 minutes 1 second");
      expect(await store.activeStrongReadGrant(grantBinding)).toBeNull();
      const next = await askGrant();
      expect(next).toMatchObject({ reused: false });
      expect(next.id).not.toBe(out.id);
      expect(await row(out.id)).toMatchObject({ status: "expired" });
      // It ended as granted: its own activity row, not an undecided lapse.
      expect(await activity("approval.grantEnded")).toEqual([
        expect.objectContaining({
          actorId: OWNER,
          entityId: out.id,
          data: {
            action: "grant.strongReads",
            channel: "mcp",
            client: "ACME Agent",
          },
        }),
      ]);
      expect(await activity("approval.expired")).toHaveLength(0);
      // A grant nobody decided lapses like any approval.
      await lapse(next.id);
      await store.expireStaleApprovals();
      expect(await activity("approval.expired")).toEqual([
        expect.objectContaining({ entityId: next.id }),
      ]);
    });

    it("belongs to its client, channel and person only", async () => {
      const out = await askGrant();
      await decisions.decideApproval(session(OWNER), out.id, "approve");
      for (const other of [
        { bindingKey: "client-2" },
        { channel: "assistant" as const },
        { userId: OTHER },
      ]) {
        expect(
          await store.activeStrongReadGrant({ ...grantBinding, ...other })
        ).toBeNull();
      }
      const consumed = await import("@/lib/approvals/consumed");
      const proof = {
        id: out.id,
        actionId: "grant.strongReads",
        inputHash: "grant",
      };
      expect(await consumed.verifiedStrongReadGrant(proof, grantBinding)).toBe(
        true
      );
      for (const other of [
        { bindingKey: "client-2" },
        { channel: "assistant" },
        { userId: OTHER },
      ]) {
        expect(
          await consumed.verifiedStrongReadGrant(proof, {
            ...grantBinding,
            ...other,
          })
        ).toBe(false);
      }
      // An Assistant conversation asks for its own.
      const chat = await askGrant({
        channel: "assistant",
        conversationId: CONVERSATION,
      });
      expect(chat.id).not.toBe(out.id);
      expect(await row(chat.id)).toMatchObject({
        channel: "assistant",
        conversationId: CONVERSATION,
        status: "pending",
      });
    });

    it("stops at once when revoked; the next read asks again", async () => {
      const out = await askGrant();
      await decisions.decideApproval(session(OWNER), out.id, "approve");
      const view = await decisions.revokeApproval(
        session(OWNER, "password"),
        out.id
      );
      expect(view).toMatchObject({ status: "revoked", kind: "strongReads" });
      expect(view.revokedAt).not.toBeNull();
      expect(await store.activeStrongReadGrant(grantBinding)).toBeNull();
      expect(await activity("approval.revoked")).toEqual([
        expect.objectContaining({
          actorId: OWNER,
          entityId: out.id,
          data: {
            action: "grant.strongReads",
            channel: "mcp",
            client: "ACME Agent",
          },
        }),
      ]);
      await expect(
        decisions.revokeApproval(session(OWNER), out.id)
      ).rejects.toMatchObject({ code: "approvalNotRevocable" });
      const next = await askGrant();
      expect(next.reused).toBe(false);
    });

    it("revokes nothing but an active grant, and only for its owner", async () => {
      const call = await request();
      await decisions.decideApproval(session(OWNER), call.id, "approve");
      await expect(
        decisions.revokeApproval(session(OWNER), call.id)
      ).rejects.toMatchObject({ code: "approvalNotRevocable" });
      const pending = await askGrant();
      await expect(
        decisions.revokeApproval(session(OWNER), pending.id)
      ).rejects.toMatchObject({ code: "approvalNotRevocable" });
      await decisions.decideApproval(session(OWNER), pending.id, "approve");
      await expect(
        decisions.revokeApproval(session(OTHER), pending.id)
      ).rejects.toMatchObject({ status: 404 });
      expect(await row(pending.id)).toMatchObject({ status: "approved" });
      // The call's approval is untouched by the grant beside it.
      expect(await store.consumeApproval(binding, REASONS)).toEqual({
        status: "consumed",
        id: call.id,
      });
    });

    it("remembers a denial for one lifetime", async () => {
      const out = await askGrant();
      await decisions.decideApproval(session(OWNER), out.id, "deny");
      expect(await store.recentlyDeniedStrongReadGrant(grantBinding)).toBe(
        out.id
      );
      await d
        .update(schema.agentApprovals)
        .set({ decidedAt: sql`now() - interval '11 minutes'` })
        .where(eq(schema.agentApprovals.id, out.id));
      expect(
        await store.recentlyDeniedStrongReadGrant(grantBinding)
      ).toBeNull();
    });
  });

  it("expires every lapsed open row in one sweep", async () => {
    const a = await request();
    const b = await request({
      inputHash: canonicalInputHash("database.drop", { other: 2 }),
    });
    const c = await request({
      inputHash: canonicalInputHash("database.drop", { other: 3 }),
    });
    await lapse(a.id);
    await lapse(b.id);
    expect(await store.expireStaleApprovals()).toBe(2);
    expect(await store.expireStaleApprovals()).toBe(0);
    expect(await row(c.id)).toMatchObject({ status: "pending" });
    expect(await activity("approval.expired")).toHaveLength(2);
  });
});
