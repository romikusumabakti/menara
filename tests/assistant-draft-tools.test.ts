import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolContext } from "@/lib/assistant/tool-defs";
import { createSpreadsheetCalls } from "@/lib/assistant/tools/spreadsheets";
import { createUploadReading } from "@/lib/assistant/upload-reader";
import type { AssistantViewer } from "@/lib/assistant/viewer";

// propose_brd_draft / propose_jira_draft: the model writes the draft as the
// tool call's input; the tool validates it, stores it with the chat and
// returns only the draft id.

const store = vi.hoisted(() => ({
  insertDraft: vi.fn(),
  suggestDraftProject: vi.fn(),
}));
vi.mock("@/lib/assistant/draft-store", () => store);

const { executeTool, autoToolCatalog } = await import(
  "@/lib/assistant/tool-defs"
);

const viewer: AssistantViewer = {
  userId: "u1",
  orgRole: "admin",
  projectIds: ["p1", "p2"],
  canManageKnowledge: false,
  scope: {
    userId: "u1",
    orgRole: "admin",
    projectRoles: {},
    seesAllProjects: false,
  },
};

const ctx = {
  mode: "auto",
  viewer,
  conversationId: "c1",
  attachments: [],
  uploads: [],
  nativeFiles: false,
  reading: createUploadReading(),
  made: new Set<string>(),
  making: createSpreadsheetCalls(),
  data: {} as ToolContext["data"],
  snapshotsFor: async () => [],
  sourcesFor: async () => [],
  versionsFor: () => ({ error: "unknown_project" }) as const,
  listProjects: async () => [],
} as ToolContext;

const BRD = {
  title: "Iuran module",
  sections: [
    { heading: "Business Requirement Summary", body: "Ringkasan iuran." },
  ],
};
const JIRA = {
  summary: "Iuran total is wrong",
  issueType: "Bug",
  description: "Total tidak sesuai.",
  acceptanceCriteria: ["Total sama dengan jumlah baris"],
};

beforeEach(() => {
  vi.clearAllMocks();
  store.insertDraft.mockResolvedValue("d1");
  store.suggestDraftProject.mockResolvedValue("p1");
});

describe("draft tools", () => {
  it("saves a BRD draft and returns its id", async () => {
    const result = await executeTool("propose_brd_draft", BRD, ctx);
    expect(result).toMatchObject({
      ok: true,
      data: { draftId: "d1", kind: "brd" },
    });
    expect(store.insertDraft).toHaveBeenCalledWith({
      conversationId: "c1",
      projectId: "p1",
      kind: "brd",
      content: BRD,
    });
  });

  it("saves a Jira draft and returns its id", async () => {
    const result = await executeTool("propose_jira_draft", JIRA, ctx);
    expect(result).toMatchObject({
      ok: true,
      data: { draftId: "d1", kind: "jira" },
    });
    expect(store.insertDraft).toHaveBeenCalledWith({
      conversationId: "c1",
      projectId: "p1",
      kind: "jira",
      content: JIRA,
    });
    // Only a project the viewer sees is suggested.
    const sees = store.suggestDraftProject.mock.calls[0]?.[1] as (
      id: string
    ) => boolean;
    expect(sees("p2")).toBe(true);
    expect(sees("p9")).toBe(false);
  });

  it("rejects an invalid draft", async () => {
    const result = await executeTool(
      "propose_jira_draft",
      { ...JIRA, summary: "  " },
      ctx
    );
    expect(result.ok).toBe(false);
    expect(store.insertDraft).not.toHaveBeenCalled();
    const long = await executeTool(
      "propose_brd_draft",
      { ...BRD, title: "x".repeat(256) },
      ctx
    );
    expect(long.ok).toBe(false);
  });

  it("reports a save failure to the model", async () => {
    store.insertDraft.mockRejectedValue(
      new Error("connection refused db:5432")
    );
    const result = await executeTool("propose_brd_draft", BRD, ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("not saved");
      expect(result.error).not.toContain("5432");
    }
  });

  it("saves without a project when the suggestion fails", async () => {
    store.suggestDraftProject.mockRejectedValue(new Error("db down"));
    const result = await executeTool("propose_brd_draft", BRD, ctx);
    expect(result.ok).toBe(true);
    expect(store.insertDraft).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: null })
    );
  });

  it("refuses outside a chat", async () => {
    const result = await executeTool("propose_brd_draft", BRD, {
      ...ctx,
      conversationId: undefined,
    } as ToolContext);
    expect(result.ok).toBe(false);
    expect(store.insertDraft).not.toHaveBeenCalled();
  });

  it("keeps the draft tools out of the MCP catalog", () => {
    const names = autoToolCatalog(viewer).map((e) => e.name);
    expect(names).toContain("list_commits");
    expect(names).not.toContain("propose_brd_draft");
    expect(names).not.toContain("propose_jira_draft");
  });
});
