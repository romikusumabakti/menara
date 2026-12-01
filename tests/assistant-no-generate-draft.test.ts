import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

// Drafts come from the propose_* tools; no request writes one any more.
describe("generate-draft is gone", () => {
  it("no client or server code calls generate-draft", () => {
    const grep = spawnSync(
      "git",
      [
        "grep",
        "-nE",
        "generate-draft|generateDraft|generateConversationDraft|useDraftGeneration",
        "--",
        "web",
        "server",
        "lib",
      ],
      { encoding: "utf8" }
    );
    // Exit 1 = no match.
    expect({ status: grep.status, hits: grep.stdout }).toEqual({
      status: 1,
      hits: "",
    });
  });
});
