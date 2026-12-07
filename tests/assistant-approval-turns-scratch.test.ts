import { execFileSync, spawnSync } from "node:child_process";
import { asc, eq, sql } from "drizzle-orm";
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
import type { PendingTurn } from "@/lib/assistant/turn-approvals";
import * as schema from "@/lib/db/schema";

// The decision side of the Assistant's approval round-trip against a real
// Postgres (the 20261207000015 migration included): deciding a chat's
// approval (or its expiry) records the decision on the answer awaiting it;
// once every approval is decided the answer ends (done) and a queued
// continuation answer is inserted after it, holding the decisions, and its
// turn is queued; an answer the chat moved past ends without one. The
// turn queue is mocked (no Valkey). Same setup as approvals-scratch.
//
//   APPROVALS_SCRATCH_DB=1 env -u SECRETS_KEY bun --bun vitest run tests/assistant-approval-turns-scratch.test.ts
const enabled = process.env.APPROVALS_SCRATCH_DB === "1";
const CONTAINER = "menara-postgres";
const DB_NAME = "assistant_approval_turns_scratch";

vi.mock("@/lib/auth", () => ({
  auth: { api: { getSession: async () => null }, handler: vi.fn() },
}));
vi.mock("@/lib/queue", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/queue")>()),
  enqueue: async () => {},
}));
vi.mock("@/lib/notifications/bus", () => ({
  publishNotification: async () => {},
}));
const turns = vi.hoisted(() => ({ queued: [] as string[] }));
vi.mock("@/lib/assistant/queue", () => ({
  enqueueAssistantTurn: async (messageId: string) => {
    turns.queued.push(messageId);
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

const OWNER = "00000000-0000-7000-8000-00000000a001";
const CONVERSATION = "00000000-0000-7000-8000-00000000c001";

const shred = defineAction({
  id: "widget.shred",
  area: "databases",
  titleKey: "actions.widget.shred",
  description: "Shred a widget",
  input: z.object({ name: z.string() }),
  permission: { org: { instance: ["manage"] } },
  strong: false,
  environment: "none",
  risk: "destructive",
  summary: (input) => ({
    titleKey: "actions.widget.shred",
    params: { name: input.name },
  }),
  run: async () => ({ shredded: true }),
});

const scope: AccessScope = {
  userId: OWNER,
  orgRole: "admin",
  projectRoles: {},
  seesAllProjects: false,
};
const via = { channel: "assistant", conversationId: CONVERSATION } as const;

type DecidingSession = Parameters<
  typeof import("@/lib/approvals/decide").decideApproval
>[0];
const session = {
  user: { id: OWNER, role: "admin" },
  session: { signInMethod: "passkey", impersonatedBy: null },
} as unknown as DecidingSession;

describe.skipIf(!enabled)("the Assistant's approval turns on Postgres", () => {
  let client: ReturnType<typeof postgres>;
  let d: ReturnType<typeof drizzle>;
  let previousUrl: string | undefined;
  let store: typeof import("@/lib/approvals/store");
  let decisions: typeof import("@/lib/approvals/decide");

  /** Opens an approval for shredding `name`, as the chat's call would. */
  const ask = (name: string) =>
    store.requestApproval({
      scope,
      via,
      action: shred,
      input: { name },
      inputHash: canonicalInputHash("widget.shred", { name }),
      reasons: ["irreversible"],
      strong: false,
    });

  /** The question and an answer awaiting the given approvals. */
  const awaiting = async (approvalIds: string[]) => {
    await d.insert(schema.assistantMessages).values({
      conversationId: CONVERSATION,
      role: "user",
      status: "done",
      content: "Shred the widgets.",
    });
    const pendingTurn: PendingTurn = {
      messages: [
        {
          role: "assistant",
          content: approvalIds.flatMap((id, i) => [
            {
              type: "tool-call" as const,
              toolCallId: `call-${i}`,
              toolName: "shred_widget",
              input: { name: `w${i}` },
            },
            {
              type: "tool-approval-request" as const,
              approvalId: id,
              toolCallId: `call-${i}`,
            },
          ]),
        },
      ],
      approvals: approvalIds.map((id, i) => ({
        approvalId: id,
        toolCallId: `call-${i}`,
        toolName: "shred_widget",
        input: { name: `w${i}` },
      })),
      activeTools: ["shred_widget"],
    };
    const [answer] = await d
      .insert(schema.assistantMessages)
      .values({
        conversationId: CONVERSATION,
        role: "assistant",
        status: "awaiting_approval",
        content: "I will shred them.",
        parts: approvalIds.map((id, i) => ({
          type: "dynamic-tool",
          toolName: "shred_widget",
          toolCallId: `call-${i}`,
          state: "approval-requested",
          input: { name: `w${i}` },
          approval: { id },
        })),
        pendingTurn,
      })
      .returning({ id: schema.assistantMessages.id });
    if (!answer) throw new Error("expected an answer");
    return answer.id;
  };
  const answers = () =>
    d
      .select()
      .from(schema.assistantMessages)
      .where(eq(schema.assistantMessages.role, "assistant"))
      .orderBy(asc(schema.assistantMessages.id));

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
    await d.insert(schema.users).values({
      id: OWNER,
      name: "Owner",
      email: "owner@example.com",
      role: "admin",
    });
    await d
      .insert(schema.assistantConversations)
      .values({ id: CONVERSATION, userId: OWNER });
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
    await d.delete(schema.assistantMessages);
    await d.delete(schema.agentApprovals);
    await d.delete(schema.notifications);
    await d.delete(schema.activityLog);
    turns.queued.length = 0;
  });

  it("continues after an approval: the answer ends and a queued continuation holds the decision", async () => {
    const approval = await ask("w0");
    const answerId = await awaiting([approval.id]);
    await decisions.decideApproval(session, approval.id, "approve");

    const [ended, continuation] = await answers();
    expect(ended).toMatchObject({
      id: answerId,
      status: "done",
      pendingTurn: null,
      content: "I will shred them.",
    });
    expect(ended?.finishedAt).not.toBeNull();
    expect(ended?.parts).toEqual([
      expect.objectContaining({
        state: "approval-responded",
        approval: { id: approval.id, approved: true },
      }),
    ]);
    expect(continuation).toMatchObject({ status: "queued" });
    expect(continuation?.continuation?.approvals).toEqual([
      expect.objectContaining({
        approvalId: approval.id,
        decision: { approved: true },
      }),
    ]);
    expect(continuation?.continuation?.activeTools).toEqual(["shred_widget"]);
    expect(turns.queued).toEqual([continuation?.id]);
  });

  it("continues after a denial with approvalDenied", async () => {
    const approval = await ask("w0");
    await awaiting([approval.id]);
    await decisions.decideApproval(session, approval.id, "deny");
    const [, continuation] = await answers();
    expect(continuation?.continuation?.approvals[0]?.decision).toEqual({
      approved: false,
      reason: "approvalDenied",
    });
    expect(turns.queued).toHaveLength(1);
  });

  it("continues after the expiry sweep with approvalExpired", async () => {
    const approval = await ask("w0");
    await awaiting([approval.id]);
    await d
      .update(schema.agentApprovals)
      .set({ expiresAt: sql`now() - interval '1 second'` })
      .where(eq(schema.agentApprovals.id, approval.id));
    expect(await store.expireStaleApprovals()).toBe(1);
    const [ended, continuation] = await answers();
    expect(ended?.status).toBe("done");
    expect(continuation?.continuation?.approvals[0]?.decision).toEqual({
      approved: false,
      reason: "approvalExpired",
    });
    expect(turns.queued).toEqual([continuation?.id]);
  });

  it("waits for every approval of the answer before continuing", async () => {
    const first = await ask("w0");
    const second = await ask("w1");
    const answerId = await awaiting([first.id, second.id]);
    await decisions.decideApproval(session, first.id, "approve");
    let rows = await answers();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: answerId,
      status: "awaiting_approval",
    });
    expect(rows[0]?.pendingTurn?.approvals.map((a) => a.decision)).toEqual([
      { approved: true },
      undefined,
    ]);
    expect(turns.queued).toEqual([]);

    await decisions.decideApproval(session, second.id, "deny");
    rows = await answers();
    expect(rows).toHaveLength(2);
    expect(rows[1]?.continuation?.approvals.map((a) => a.decision)).toEqual([
      { approved: true },
      { approved: false, reason: "approvalDenied" },
    ]);
    expect(turns.queued).toEqual([rows[1]?.id]);
  });

  it("ends an answer the chat moved past without a continuation", async () => {
    const approval = await ask("w0");
    const answerId = await awaiting([approval.id]);
    // A newer question was sent meanwhile.
    await d.insert(schema.assistantMessages).values({
      conversationId: CONVERSATION,
      role: "user",
      status: "done",
      content: "Never mind.",
    });
    await decisions.decideApproval(session, approval.id, "approve");
    const rows = await answers();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: answerId,
      status: "done",
      pendingTurn: null,
    });
    expect(turns.queued).toEqual([]);
  });

  it("leaves an answer that did not ask for the approval alone", async () => {
    const answerId = await awaiting(["00000000-0000-7000-8000-00000000dead"]);
    const approval = await ask("w9");
    await decisions.decideApproval(session, approval.id, "approve");
    const rows = await answers();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: answerId,
      status: "awaiting_approval",
    });
    expect(turns.queued).toEqual([]);
  });
});
