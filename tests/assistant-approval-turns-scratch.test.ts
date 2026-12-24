import { execFileSync, spawnSync } from "node:child_process";
import { simulateReadableStream } from "ai";
import { MockLanguageModelV4 } from "ai/test";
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
// Made files are kept here, not in a bucket.
const objects = vi.hoisted(() => new Map<string, Uint8Array>());
vi.mock("@/lib/storage", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/storage")>()),
  putObject: async (key: string, bytes: Uint8Array) => {
    objects.set(key, new Uint8Array(bytes));
  },
  deleteObject: async (key: string) => {
    objects.delete(key);
  },
  getObjectBytes: async (key: string) => {
    const bytes = objects.get(key);
    if (!bytes) throw new Error("NoSuchKey");
    return bytes;
  },
}));
const turns = vi.hoisted(() => ({ queued: [] as string[], fail: false }));
vi.mock("@/lib/assistant/queue", () => ({
  enqueueAssistantTurn: async (messageId: string) => {
    if (turns.fail) throw new Error("valkey down");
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

type Call = { id: string; name: string; input: unknown };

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
    return awaitingAnswer(approvalIds);
  };
  /** An answer awaiting the given approvals, after the last message. */
  const awaitingAnswer = async (approvalIds: string[]) => {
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
  /**
   * Runs a queued answer whose model answers with each step in turn; the
   * prompts it was sent.
   */
  const run = async (messageId: string, steps: (Call | string)[]) => {
    const { setRateLimitConnectionForTests } = await import("@/lib/rate-limit");
    setRateLimitConnectionForTests({
      multi() {
        const chain = {
          incrby: () => chain,
          expire: () => chain,
          exec: async () => [
            [null, 1],
            [null, 1],
          ],
        };
        return chain;
      },
    } as never);
    const { runTurn } = await import("@/lib/assistant/run-turn");
    const { PROVIDERS } = await import("@/lib/assistant/providers");

    const model = new MockLanguageModelV4({
      doStream: async () => {
        const step = steps.shift();
        if (step === undefined) throw new Error("no scripted step left");
        return {
          stream: simulateReadableStream({
            chunks: [
              ...(typeof step === "string"
                ? [
                    { type: "text-start" as const, id: "t" },
                    { type: "text-delta" as const, id: "t", delta: step },
                    { type: "text-end" as const, id: "t" },
                  ]
                : [
                    {
                      type: "tool-call" as const,
                      toolCallId: step.id,
                      toolName: step.name,
                      input: JSON.stringify(step.input),
                    },
                  ]),
              {
                type: "finish" as const,
                finishReason: {
                  unified:
                    typeof step === "string"
                      ? ("stop" as const)
                      : ("tool-calls" as const),
                  raw: undefined,
                },
                usage: {
                  inputTokens: {
                    total: 1,
                    noCache: 1,
                    cacheRead: 0,
                    cacheWrite: 0,
                  },
                  outputTokens: { total: 1, text: 1, reasoning: undefined },
                },
              },
            ],
          }),
        };
      },
    });
    await runTurn(messageId, {
      model,
      loadRuntime: async () =>
        ({
          model: "unused",
          provider: PROVIDERS[0],
          modelId: "configured-model",
          effort: "medium",
          prices: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
          dailyCapUsd: 100,
          orgContext: null,
        }) as never,
      loadViewer: async () => ({
        userId: OWNER,
        orgRole: "admin",
        projectIds: [],
        canManageKnowledge: true,
        scope,
      }),
      loadProjects: async () => [],
      publishStream: (_id, stream) => stream.pipeTo(new WritableStream()),
      generateTitle: async () => undefined,
    });
    return model.doStreamCalls.map(({ prompt }) =>
      prompt.filter((m) => m.role !== "system")
    );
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
    const { registerActions } = await import("@/lib/actions/registry");
    registerActions([shred]);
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
    objects.clear();
    turns.queued.length = 0;
    turns.fail = false;
    vi.restoreAllMocks();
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

  it("records the Assistant and its conversation on approval.requested", async () => {
    const approval = await ask("w0");
    const [row] = await d
      .select()
      .from(schema.activityLog)
      .where(eq(schema.activityLog.entityId, approval.id));
    expect(row?.data).toEqual({
      action: "widget.shred",
      channel: "assistant",
      client: "",
      viaChannel: "assistant",
      viaClient: "Assistant",
      viaConversationId: CONVERSATION,
    });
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

  it("lets the continuation read a file made before the approval, which a retry keeps", async () => {
    const files = await import("@/lib/assistant/file-store");
    const { claimMessage, loadTurn } = await import(
      "@/lib/assistant/turn-store"
    );
    const { replaceLastAnswer } = await import(
      "@/lib/assistant/conversation-store"
    );
    const approval = await ask("w0");
    const answerId = await awaiting([approval.id]);
    const made = (n: number, messageId: string) => ({
      id: `00000000-0000-7000-8000-00000000f00${n}`,
      userId: OWNER,
      conversationId: CONVERSATION,
      messageId,
      storageKey: `assistant/${OWNER}/${n}`,
      filename: "cases.xlsx",
      mediaType: "application/x-test",
      size: 1,
    });
    await d.insert(schema.assistantFiles).values(made(1, answerId));
    await decisions.decideApproval(session, approval.id, "approve");
    const continuationId = (await answers())[1]?.id ?? "";
    const turn = await loadTurn(continuationId);
    expect(turn?.continuation).not.toBeNull();
    expect(turn?.uploads.map((u) => u.id)).toEqual([made(1, answerId).id]);

    expect(await claimMessage(continuationId)).toBe(true);
    expect(await files.insertMadeFile(made(2, continuationId))).toBe(true);
    await d
      .update(schema.assistantMessages)
      .set({ status: "done" })
      .where(eq(schema.assistantMessages.id, continuationId));
    const retried = await replaceLastAnswer(CONVERSATION);
    expect(retried).toMatchObject({ storageKeys: [`assistant/${OWNER}/2`] });
    const left = await d.select().from(schema.assistantFiles);
    expect(left.map((f) => f.messageId)).toEqual([answerId]);
  });

  it("replays what a retry kept after its own approval, as the retry sent it", async () => {
    const { replaceLastAnswer } = await import(
      "@/lib/assistant/conversation-store"
    );

    // An answer paused, was approved, and its second part is retried.
    const approval = await ask("w0");
    await awaiting([approval.id]);
    await decisions.decideApproval(session, approval.id, "approve");
    await d
      .update(schema.assistantMessages)
      .set({ status: "done", content: "Shredded.", continuation: null })
      .where(eq(schema.assistantMessages.status, "queued"));
    const retried = await replaceLastAnswer(CONVERSATION);
    if (typeof retried === "string") throw new Error(retried);

    // The retry asks for an approval itself.
    const requests = await run(retried.assistantMessageId, [
      {
        id: "call-find",
        name: "find_actions",
        input: { query: "shred widget", area: null },
      },
      { id: "call-new", name: "shred_widget", input: { name: "w1" } },
    ]);
    expect(requests).toHaveLength(2);
    const [asked, before] = requests;
    expect(asked?.map((m) => m.role)).toEqual(["user", "assistant", "user"]);
    expect(JSON.stringify(asked?.slice(1))).toMatch(
      /I will shred them\..*was discarded/
    );
    const paused = (await answers()).at(-1);
    expect(paused?.status).toBe("awaiting_approval");
    const again = paused?.pendingTurn?.approvals[0]?.approvalId ?? "";
    await decisions.decideApproval(session, again, "approve");

    const continuation = (await answers()).at(-1);
    expect(continuation?.status).toBe("queued");
    const [replayed] = await run(continuation?.id ?? "", ["Done."]);
    expect(replayed?.slice(0, before?.length)).toEqual(before ?? []);
    expect(replayed?.slice(before?.length).map((m) => m.role)).toEqual([
      "assistant",
      "tool",
    ]);
    expect((await answers()).at(-1)).toMatchObject({
      status: "done",
      content: "Done.",
    });
  });

  it("replaces a file made before the approval, and goes on counting", async () => {
    const spreadsheet = (
      id: string,
      filename: string,
      copy: string | null = null
    ): Call => ({
      id,
      name: "create_spreadsheet",
      input: {
        filename,
        sheets: [
          {
            name: "Cases",
            header: null,
            blocks: [
              ...(copy
                ? [
                    {
                      copy: {
                        file_id: copy,
                        sheet: "Cases",
                        from_row: 1,
                        to_row: 1,
                        columns: null,
                      },
                      rows: null,
                      highlight: false,
                    },
                  ]
                : []),
              { copy: null, rows: [[id]], highlight: false },
            ],
          },
        ],
      },
    });
    const filesNow = () =>
      d
        .select()
        .from(schema.assistantFiles)
        .orderBy(asc(schema.assistantFiles.id));
    const store2 = await import("@/lib/assistant/conversation-store");
    const asked = await store2.insertTurn({
      conversationId: CONVERSATION,
      text: "Make the file, then shred w1.",
      attachmentIds: [],
      context: { kind: "auto" },
    });
    if (typeof asked === "string") throw new Error(asked);

    // The answer makes two files and pauses.
    await run(asked.assistantMessageId, [
      spreadsheet("one", "cases.xlsx"),
      spreadsheet("two", "other.xlsx"),
      {
        id: "call-find",
        name: "find_actions",
        input: { query: "shred widget", area: null },
      },
      { id: "call-shred", name: "shred_widget", input: { name: "w1" } },
    ]);
    const [first, other] = await filesNow();
    if (!first || !other) throw new Error("expected two files");
    const paused = (await answers()).at(-1);
    expect(paused?.status).toBe("awaiting_approval");
    await decisions.decideApproval(
      session,
      paused?.pendingTurn?.approvals[0]?.approvalId ?? "",
      "approve"
    );

    // The rest of it adds to the first file under the same name.
    const continuation = (await answers()).at(-1);
    const requests = await run(continuation?.id ?? "", [
      spreadsheet("three", "cases.xlsx", first.id),
      {
        id: "gone",
        name: "read_upload",
        input: { file_id: first.id, sheet: null, start: null, columns: null },
      },
      spreadsheet("four", "third.xlsx"),
      spreadsheet("five", "fourth.xlsx"),
      spreadsheet("six", "fifth.xlsx"),
      "Done.",
    ]);
    const rows = await filesNow();
    expect(rows.map((f) => [f.filename, f.messageId])).toEqual([
      ["other.xlsx", asked.assistantMessageId],
      ["cases.xlsx", continuation?.id],
      ["third.xlsx", continuation?.id],
      ["fourth.xlsx", continuation?.id],
    ]);
    expect([...objects.keys()].sort()).toEqual(
      rows.map((f) => f.storageKey).sort()
    );
    const sent = JSON.stringify(requests.at(-1));
    expect(sent).toContain(
      `file ${first.id} was replaced in this answer by file ${rows[1]?.id}`
    );
    // Two before the approval and three after it.
    expect(sent.match(/at most 5 files can be made/g)).toHaveLength(1);
    expect((await answers()).at(-1)).toMatchObject({
      status: "done",
      content: "Done.",
    });
  }, 20_000);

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

  it("a new question ends the earlier answer's pending approvals expired", async () => {
    const first = await ask("w0");
    const second = await ask("w1");
    const answerId = await awaiting([first.id, second.id]);
    // A newer question was sent meanwhile.
    await d.insert(schema.assistantMessages).values({
      conversationId: CONVERSATION,
      role: "user",
      status: "done",
      content: "Never mind.",
    });
    const { lapseSupersededApprovals } = await import(
      "@/lib/assistant/approval-turns"
    );
    await lapseSupersededApprovals(CONVERSATION, OWNER);

    const rows = await d.select().from(schema.agentApprovals);
    expect(rows.map((r) => r.status)).toEqual(["expired", "expired"]);
    const rowsOfAnswers = await answers();
    expect(rowsOfAnswers).toHaveLength(1);
    expect(rowsOfAnswers[0]).toMatchObject({
      id: answerId,
      status: "done",
      pendingTurn: null,
    });
    expect(turns.queued).toEqual([]);
    expect(await store.listOpenApprovals(OWNER, { kind: "call" })).toEqual([]);
  });

  it("a retry or an edit of an awaiting answer ends its approvals expired", async () => {
    const turnsOf = await import("@/lib/assistant/approval-turns");
    const store2 = await import("@/lib/assistant/conversation-store");
    for (const how of ["retry", "edit"] as const) {
      await d.delete(schema.assistantMessages);
      await d.delete(schema.agentApprovals);
      const approval = await ask("w0");
      await awaiting([approval.id]);
      const awaited = await turnsOf.awaitedApprovalIds(CONVERSATION, {
        includeLatest: true,
      });
      expect(awaited).toEqual([approval.id]);
      const result =
        how === "retry"
          ? await store2.replaceLastAnswer(CONVERSATION, new Date())
          : await store2.editLastQuestion(
              OWNER,
              CONVERSATION,
              "Again.",
              new Date()
            );
      expect(typeof result).toBe("object");
      await turnsOf.lapseSupersededApprovals(CONVERSATION, OWNER, awaited);
      const [row] = await d.select().from(schema.agentApprovals);
      expect(row?.status).toBe("expired");
    }
  });

  it("continues an answer whose approval was decided while it still streamed", async () => {
    const approval = await ask("w0");
    // Decided before the answer was awaiting: the decision found no row.
    await d.insert(schema.assistantMessages).values({
      conversationId: CONVERSATION,
      role: "user",
      status: "done",
      content: "Shred it.",
    });
    const [streaming] = await d
      .insert(schema.assistantMessages)
      .values({
        conversationId: CONVERSATION,
        role: "assistant",
        status: "streaming",
      })
      .returning({ id: schema.assistantMessages.id });
    await decisions.decideApproval(session, approval.id, "approve");
    expect(turns.queued).toEqual([]);
    // The turn ends awaiting it, then settles what is decided already.
    const { finishMessage } = await import("@/lib/assistant/turn-store");
    const { settleDecidedApprovals } = await import(
      "@/lib/assistant/approval-turns"
    );
    await finishMessage(streaming?.id ?? "", {
      status: "awaiting_approval",
      content: "",
      parts: [],
      pendingTurn: {
        messages: [],
        approvals: [
          {
            approvalId: approval.id,
            toolCallId: "call-0",
            toolName: "shred_widget",
            input: { name: "w0" },
          },
        ],
        activeTools: [],
      },
    });
    await settleDecidedApprovals(streaming?.id ?? "");
    const [ended, continuation] = await answers();
    expect(ended?.status).toBe("done");
    expect(continuation?.continuation?.approvals[0]?.decision).toEqual({
      approved: true,
    });
    expect(turns.queued).toEqual([continuation?.id]);
    // Settling again changes nothing: one continuation.
    await settleDecidedApprovals(streaming?.id ?? "");
    await store.continueAssistantTurns([
      { id: approval.id, conversationId: CONVERSATION, status: "approved" },
    ]);
    expect(await answers()).toHaveLength(2);
    expect(turns.queued).toHaveLength(1);
  });

  it("applies a decision to every answer awaiting the same approval; only the latest continues", async () => {
    const approval = await ask("w0");
    const older = await awaiting([approval.id]);
    // A new question, and the model asks the same call again (same row).
    const newer = await awaiting([approval.id]);
    await decisions.decideApproval(session, approval.id, "approve");
    const rows = await answers();
    expect(rows.map((r) => [r.id, r.status, r.pendingTurn])).toEqual([
      [older, "done", null],
      [newer, "done", null],
      [rows[2]?.id, "queued", null],
    ]);
    expect(rows[2]?.continuation?.approvals[0]?.decision).toEqual({
      approved: true,
    });
    expect(turns.queued).toEqual([rows[2]?.id]);
  });

  it("ends the awaiting answer failed when its continuation cannot be settled", async () => {
    const approval = await ask("w0");
    const answerId = await awaiting([approval.id]);
    // Parts that are not a list make the settle throw midway.
    await d
      .update(schema.assistantMessages)
      .set({ parts: {} as never })
      .where(eq(schema.assistantMessages.id, answerId));
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    await store.continueAssistantTurns([
      { id: approval.id, conversationId: CONVERSATION, status: "approved" },
    ]);
    const [ended] = await answers();
    expect(ended).toMatchObject({
      id: answerId,
      status: "failed",
      errorCode: "assistant.failed",
      pendingTurn: null,
    });
    expect(logged).toHaveBeenCalled();
    expect(turns.queued).toEqual([]);
  });

  it("fails a continuation that cannot be queued, so the chat takes a new question", async () => {
    const approval = await ask("w0");
    await awaiting([approval.id]);
    turns.fail = true;
    vi.spyOn(console, "error").mockImplementation(() => {});
    await decisions.decideApproval(session, approval.id, "approve");
    const [, continuation] = await answers();
    expect(continuation).toMatchObject({
      status: "failed",
      errorCode: "assistant.unavailable",
      continuation: null,
    });
    const { insertTurn } = await import("@/lib/assistant/conversation-store");
    const next = await insertTurn({
      conversationId: CONVERSATION,
      text: "Try again.",
      attachmentIds: [],
      context: { kind: "auto" },
    });
    expect(next).toHaveProperty("assistantMessageId");
  });

  it("clears the turn state when an answer is stopped, fails to queue or is swept", async () => {
    const state: PendingTurn = { messages: [], approvals: [], activeTools: [] };
    const queuedWith = async (createdAt?: Date) => {
      const [row] = await d
        .insert(schema.assistantMessages)
        .values({
          conversationId: CONVERSATION,
          role: "assistant",
          status: "queued",
          continuation: state,
          pendingTurn: state,
          ...(createdAt && { createdAt }),
        })
        .returning({ id: schema.assistantMessages.id });
      return row?.id ?? "";
    };
    const stateOf = async (id: string) => {
      const [row] = await d
        .select()
        .from(schema.assistantMessages)
        .where(eq(schema.assistantMessages.id, id));
      return [row?.status, row?.continuation, row?.pendingTurn];
    };
    const conversations = await import("@/lib/assistant/conversation-store");
    const turnStore = await import("@/lib/assistant/turn-store");

    const stopped = await queuedWith();
    await conversations.stopPendingAnswer(CONVERSATION);
    expect(await stateOf(stopped)).toEqual(["failed", null, null]);

    const unqueued = await queuedWith();
    await conversations.failQueuedMessage(unqueued, "assistant.unavailable");
    expect(await stateOf(unqueued)).toEqual(["failed", null, null]);

    const stale = await queuedWith(new Date(Date.now() - 60 * 60 * 1000));
    await turnStore.failStaleAssistantMessages();
    expect(await stateOf(stale)).toEqual(["failed", null, null]);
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
