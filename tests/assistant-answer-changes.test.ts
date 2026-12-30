import { describe, expect, it } from "vitest";
import { AGENT_ACTIONS } from "@/lib/actions";
import { mayWrite } from "@/lib/actions/offer";
import { assistantToolName, FIND_ACTIONS } from "@/lib/assistant/action-tools";
import type { AssistantPart } from "@/lib/assistant/turn-parts";
import { mayHaveChangedData } from "@/web/components/assistant/answer-changes";

// Which finished answers make the page beside the chat read its data again:
// those that ran a tool that can change something. The client knows a tool by
// its name only, so the names are checked here against the action registry.

type ToolPart = Extract<AssistantPart, { type: "dynamic-tool" }>;
const ran = (toolName: string): AssistantPart => ({
  type: "dynamic-tool",
  toolName,
  toolCallId: "c1",
  state: "output-available",
  input: {},
  output: { ok: true, meta: {} },
});
const offered = AGENT_ACTIONS.filter(
  (def) => !def.channels || def.channels.includes("assistant")
);

describe("mayHaveChangedData", () => {
  it("counts every action that can write", () => {
    const missed = offered
      .filter(mayWrite)
      .map(assistantToolName)
      .filter((name) => !mayHaveChangedData([ran(name)]));
    expect(missed).toEqual([]);
  });

  it("leaves out the reads an answer usually makes", () => {
    for (const name of [
      FIND_ACTIONS,
      "list_issues",
      "get_issue",
      "get_run",
      "search_code",
      "read_file",
      "read_knowledge",
      "compare_code",
      "query_database",
      "recent_activity",
      "propose_jira_draft",
    ]) {
      expect(mayHaveChangedData([ran(name)]), name).toBe(false);
    }
  });

  it("counts a call that failed midway, not one that never ran", () => {
    const call = {
      type: "dynamic-tool",
      toolName: "set_issue_status",
      toolCallId: "c1",
      input: {},
    } as const;
    const parts: [ToolPart, boolean][] = [
      [{ ...call, state: "output-error", errorText: "x" }, true],
      [{ ...call, state: "approval-requested", approval: { id: "a" } }, false],
      [
        {
          ...call,
          state: "output-denied",
          approval: { id: "a", approved: false },
        },
        false,
      ],
    ];
    for (const [part, changed] of parts) {
      expect(mayHaveChangedData([part]), part.state).toBe(changed);
    }
  });

  it("an answer without parts ran nothing", () => {
    expect(mayHaveChangedData(null)).toBe(false);
    expect(mayHaveChangedData([{ type: "step-start" }])).toBe(false);
  });
});
