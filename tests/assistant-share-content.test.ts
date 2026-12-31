import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { StoredConversationDetail } from "@/lib/assistant/conversation-store";
import { copyMessages, successfulCalls } from "@/lib/assistant/share-content";
import {
  type AssistantPart,
  TOOL_FAILED_TEXT,
} from "@/lib/assistant/turn-parts";

// What the shared copy of a chat holds (lib/assistant/share-content.ts): an
// allow list, so nothing the reader does not need leaves the owner's chat.

type Message = StoredConversationDetail["messages"][number];

const message = (values: Partial<Message> = {}): Message => ({
  id: "m1",
  role: "assistant",
  content: "Answer",
  status: "done",
  errorCode: null,
  sources: null,
  parts: null,
  attachmentIds: [],
  files: [],
  context: null,
  subject: null,
  createdAt: new Date("2026-12-01T03:00:00.000Z"),
  toolCalls: [],
  rating: null,
  ...values,
});

type ToolPart = Extract<AssistantPart, { type: "dynamic-tool" }>;
const base = {
  type: "dynamic-tool" as const,
  toolName: "query_database",
  toolCallId: "call_1",
  input: { sql: "select secret_column", environment: "ACME/dev" },
};
const copyPart = (part: ToolPart) =>
  copyMessages([message({ parts: [part] })]).messages[0];

describe("copyMessages", () => {
  it("copies a question and its answer in order, field by field", () => {
    const { messages } = copyMessages([
      message({
        id: "q",
        role: "user",
        content: "Why?",
        attachmentIds: ["ACME-1:7", "ACME-1:8"],
        files: [
          { id: "f", filename: "a.png", mediaType: "image/png", size: 3 },
        ],
        context: {
          kind: "project",
          label: "Acme",
          deleted: false,
          projectId: "p1",
          environmentId: null,
        },
        subject: { kind: "issue", issueId: "i1", label: "ACME-1" },
      }),
      message({
        id: "a",
        parts: [
          { type: "step-start" },
          { type: "text", text: "Answer", state: "done" },
        ],
        rating: { rating: "down", comment: "private note" },
      }),
    ]);
    expect(messages).toEqual([
      {
        id: "q",
        role: "user",
        content: "Why?",
        status: "done",
        stopped: false,
        parts: null,
        sources: null,
        toolCalls: [],
        attachmentCount: 2,
        context: {
          kind: "project",
          label: "Acme",
          deleted: false,
          projectId: "p1",
          environmentId: null,
        },
        subject: { kind: "issue", issueId: "i1", label: "ACME-1" },
        createdAt: "2026-12-01T03:00:00.000Z",
      },
      {
        id: "a",
        role: "assistant",
        content: "Answer",
        status: "done",
        stopped: false,
        parts: [
          { type: "step-start" },
          { type: "text", text: "Answer", state: "done" },
        ],
        sources: null,
        toolCalls: [],
        attachmentCount: 0,
        context: null,
        subject: null,
        createdAt: "2026-12-01T03:00:00.000Z",
      },
    ]);
  });

  it("drops a message still being written or awaiting an approval", () => {
    const { messages } = copyMessages([
      message({ id: "a", status: "queued" }),
      message({ id: "b", status: "streaming" }),
      message({ id: "c", status: "awaiting_approval" }),
      message({ id: "d" }),
    ]);
    expect(messages.map((m) => m.id)).toEqual(["d"]);
  });

  it("keeps of a failure only whether the owner stopped it", () => {
    const copy = copyMessages([
      message({ status: "failed", errorCode: "assistant.stopped" }),
      message({ status: "failed", errorCode: "assistant.provider_auth" }),
    ]);
    expect(copy.messages.map((m) => [m.status, m.stopped])).toEqual([
      ["failed", true],
      ["failed", false],
    ]);
    expect(JSON.stringify(copy)).not.toContain("assistant.");
  });

  it("copies no unknown field, at any level", () => {
    const extra = { leaked: "LEAK" };
    const copy = copyMessages([
      {
        ...message({
          role: "user",
          context: {
            kind: "auto",
            label: null,
            deleted: false,
            projectId: null,
            environmentId: null,
            ...extra,
          },
          subject: {
            kind: "pipeline",
            targetId: "t",
            number: 4,
            label: "api #4",
            ...extra,
          } as never,
        }),
        ...extra,
      },
      message({
        sources: [
          {
            componentKey: "api",
            repoFullName: "acme/api",
            ciConnectionId: "connection-id",
            commitSha: "abc",
            ref: "main",
            deployed: true,
            deployedAt: null,
            projectKey: "ACME",
            projectName: "Acme",
            version: { kind: "branch", name: "main", ...extra },
            opened: true,
            ...extra,
          },
        ],
        parts: [
          { type: "step-start", ...extra },
          { type: "text", text: "x", ...extra },
          {
            ...base,
            state: "output-available",
            output: { ok: true, meta: { withheld: 2 }, ...extra },
            ...extra,
          },
          { type: "reasoning", text: "LEAK" } as never,
        ],
      }),
    ]);
    expect(JSON.stringify(copy)).not.toContain("LEAK");
    expect(copy.messages[0]?.subject).toEqual({
      kind: "pipeline",
      targetId: "t",
      number: 4,
      label: "api #4",
    });
    expect(copy.messages[1]?.sources).toEqual([
      {
        componentKey: "api",
        repoFullName: "acme/api",
        ciConnectionId: null,
        commitSha: "abc",
        ref: "main",
        deployed: true,
        deployedAt: null,
        projectKey: "ACME",
        projectName: "Acme",
        version: { kind: "branch", name: "main" },
        opened: true,
      },
    ]);
  });

  it("keeps a successful call's input summary and metadata, not its approval", () => {
    const copied = copyPart({
      ...base,
      state: "output-available",
      output: { ok: true, meta: { withheld: 2 } },
      approval: { id: "approval-id", approved: true },
    });
    expect(copied?.parts).toEqual([
      {
        ...base,
        state: "output-available",
        output: { ok: true, meta: { withheld: 2 } },
      },
    ]);
    expect(copied?.toolCalls).toEqual([
      { tool: "query_database", meta: { withheld: 2 } },
    ]);
  });

  it("shows a denied call without its input or approval", () => {
    const denied = {
      ...base,
      state: "output-denied",
      input: {},
      approval: { id: "shared", approved: false },
    };
    for (const part of [
      {
        ...base,
        state: "output-denied",
        approval: { id: "approval-id", approved: false, reason: "why" },
      },
      {
        ...base,
        state: "approval-responded",
        approval: { id: "approval-id", approved: false, reason: "why" },
      },
    ] as ToolPart[]) {
      const copied = copyPart(part);
      expect(copied?.parts).toEqual([denied]);
      expect(copied?.toolCalls).toEqual([]);
    }
  });

  it("shows every other call as failed, with nothing of it", () => {
    const failed = {
      ...base,
      state: "output-error",
      input: {},
      errorText: TOOL_FAILED_TEXT,
    };
    for (const part of [
      {
        ...base,
        state: "output-available",
        output: {
          ok: false,
          meta: { reason: "notEnabled" },
          code: "dbClientDisabled",
          params: { host: "db.example.com" },
        },
      },
      { ...base, state: "output-available", output: undefined },
      { ...base, state: "output-available", output: { meta: { rows: 1 } } },
      { ...base, state: "output-error", errorText: "at db.example.com" },
      { ...base, state: "input-streaming" },
      { ...base, state: "input-available" },
      {
        ...base,
        state: "approval-requested",
        approval: { id: "approval-id" },
      },
      {
        ...base,
        state: "approval-responded",
        approval: { id: "approval-id", approved: true },
      },
    ] as ToolPart[]) {
      const copied = copyPart(part);
      expect(copied?.parts, part.state).toEqual([failed]);
      expect(copied?.toolCalls).toEqual([]);
    }
  });

  it("leaves no trace of a failed query's SQL or code", () => {
    const copy = copyMessages([
      message({
        parts: [
          {
            ...base,
            state: "output-available",
            output: { ok: false, meta: {}, code: "dbClientDisabled" },
          },
        ],
        // The audit has the refused call too, without a flag.
        toolCalls: [{ tool: "query_database", meta: { reason: "refused" } }],
      }),
    ]);
    const text = JSON.stringify(copy);
    expect(text).not.toContain("secret_column");
    expect(text).not.toContain("dbClientDisabled");
    expect(text).not.toContain("refused");
  });

  it("shows a decided call once: in the continuation that ended it", () => {
    const asked = (approved: boolean): ToolPart => ({
      ...base,
      state: "approval-responded",
      approval: { id: "approval-id", approved },
    });
    const done: ToolPart = {
      ...base,
      state: "output-available",
      output: { ok: true, meta: {} },
    };
    const { messages } = copyMessages([
      message({ id: "asked", parts: [{ type: "step-start" }, asked(true)] }),
      message({ id: "continued", parts: [done] }),
    ]);
    expect(messages[0]?.parts).toEqual([{ type: "step-start" }]);
    expect(messages[1]?.parts).toHaveLength(1);
    // Another question's call that happens to reuse the id is not its end.
    const apart = copyMessages([
      message({ parts: [asked(false)] }),
      message({ role: "user" }),
      message({ parts: [done] }),
    ]);
    expect(apart.messages[0]?.parts).toHaveLength(1);
  });

  it("keeps every recorded call of an answer from before parts", () => {
    const toolCalls = [
      { tool: "read_file", meta: { paths: ["api/a.ts"] } },
      { tool: "get_issue", meta: { issueKeys: ["ACME-1"] } },
    ];
    const copied = copyMessages([message({ toolCalls })]).messages[0];
    expect(copied?.parts).toBeNull();
    expect(copied?.toolCalls).toEqual(toolCalls);
  });

  it("stays free of server code, with its types", () => {
    for (const name of ["share-content", "share-types"]) {
      const source = readFileSync(`lib/assistant/${name}.ts`, "utf8");
      const values = [
        ...source.matchAll(/^import (?!type)[^;]*from "([^"]+)"/gm),
      ].map((m) => m[1]);
      expect(values.filter((path) => path !== "./turn-parts")).toEqual([]);
    }
  });

  it("keeps of a result's metadata only what the reader's view shows", () => {
    const shown = {
      project: "ACME",
      environment: "ACME/dev",
      version: "main",
      paths: ["api/a.ts"],
      ranges: ["api/a.ts:1-9"],
      issueKeys: ["ACME-1"],
      docSlugs: ["runbook"],
      withheld: 1,
    };
    const meta = {
      ...shown,
      fileIds: ["f1"],
      madeFileId: "f2",
      draftId: "d1",
      attachmentIds: ["7"],
      projectKeys: ["BETA"],
      reason: "notEnabled",
      rows: 2,
      addedLater: "secret",
    };
    const live = message({
      parts: [
        { ...base, state: "output-available", output: { ok: true, meta } },
      ],
    });
    const legacy = message({ toolCalls: [{ tool: "read_file", meta }] });
    const [first, second] = copyMessages([live, legacy]).messages;
    expect(first?.parts).toEqual([
      {
        ...base,
        state: "output-available",
        output: { ok: true, meta: shown },
      },
    ]);
    expect(first?.toolCalls).toEqual([{ tool: "query_database", meta: shown }]);
    expect(second?.toolCalls).toEqual([{ tool: "read_file", meta: shown }]);
    // The requirements read all of it.
    expect(successfulCalls(live)[0]?.meta).toEqual(meta);
  });
});
