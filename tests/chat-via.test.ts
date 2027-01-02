import { describe, expect, it } from "vitest";
import { chatViaOf, parseChatVia } from "@/lib/chat/via";

const mcp = (client?: string) =>
  chatViaOf({ via: { channel: "mcp", clientId: "c1", client } });

describe("what a message says it was sent through", () => {
  it("names the channel and the client, and no id", () => {
    expect(mcp("Editor")).toEqual({ channel: "mcp", client: "Editor" });
    expect(
      chatViaOf({
        via: { channel: "assistant", conversationId: crypto.randomUUID() },
      })
    ).toEqual({ channel: "assistant" });
    expect(() => chatViaOf({ via: { channel: "ui" } })).toThrow();
  });

  it("makes the client's name one short line of visible text", () => {
    const nameOf = (raw?: string) => {
      const via = mcp(raw);
      return via.channel === "mcp" ? via.client : null;
    };
    expect(nameOf("  A\n\tB\u2028C\u0000D ")).toBe("A B C D");
    // What turns the text around it, and what nobody sees.
    expect(nameOf("A\u202Egnp\u2066.exe\u200B\u{E0041}")).toBe("Agnp.exe");
    expect(nameOf("x".repeat(500))).toBe(`${"x".repeat(59)}…`);
    expect(nameOf("👨‍👩‍👧‍👦".repeat(200))?.length).toBeLessThan(140);
    expect(nameOf("<b>Editor</b>")).toBe("<b>Editor</b>");
    // What is drawn as nothing, whatever kind of letter it counts as.
    expect(nameOf("E\u3164d\u115Fi\u034Ft\u2800o\uFE0Fr")).toBe("Editor");
    expect(nameOf("\u0645\u06CC\u200C\u062E")).toBe("\u0645\u06CC\u200C\u062E");
    for (const empty of [
      undefined,
      "",
      " \n ",
      "\u202E\u200B\u200D",
      "\u3164",
      "\u115F\u1160\uFFA0",
      "\u2800 \u2800",
      "\u034F",
      "…",
      "\u3164…\u2800",
      // One letter too long to show any of it.
      `x${"\u0301".repeat(200)}`,
    ]) {
      expect(nameOf(empty)).toBe("MCP");
    }
  });

  it("reads what is stored the same way, and nothing it does not know", () => {
    expect(parseChatVia({ channel: "assistant", conversationId: "x" })).toEqual(
      { channel: "assistant" }
    );
    expect(
      parseChatVia({ channel: "mcp", client: "A\u202EB\nC", clientId: "x" })
    ).toEqual({ channel: "mcp", client: "AB C" });
    for (const broken of [
      null,
      {},
      "mcp",
      { channel: "mcp" },
      { channel: "x" },
    ]) {
      expect(parseChatVia(broken)).toBeNull();
    }
  });
});
