import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

/**
 * A tiny local stand-in for an OpenAI-compatible chat-completions API, so the
 * assistant specs never reach a real provider. It streams one text answer per
 * request. A question containing "use a tool" (with no tool result in the
 * request yet) streams a preamble and then a `list_issues` call, every
 * argument null; once the request holds the tool's result it streams the
 * final answer.
 *
 * A question containing "draft a ticket" (with no tool result yet) streams a
 * `propose_jira_draft` call with fixed, valid arguments, then a short answer.
 *
 * A question containing "compare <path> with <environment slug>" (with no tool
 * result yet) calls `read_file` twice in one step: the path in the question's
 * own version, and in that environment.
 *
 * A question containing "bad links for <project>" is answered with a commit
 * and that project, both linked to addresses that do not exist.
 *
 * A question containing "list the servers" (with no tool result yet) calls
 * `list_servers`, which nobody may share.
 *
 * A question containing "merge into excel" (with no tool result yet) calls
 * `create_spreadsheet` on its first uploaded file: rows 1 to 3 copied and one
 * new, highlighted row. "merge into excel as <name>" names the new file.
 *
 * A question containing "slow" streams a word every STEP_MS for a long time,
 * so a spec can click Stop mid-answer; only its first request is slow, so a
 * Retry of the same question answers at once.
 *
 * A question containing "long answer" is answered with LONG_PARAGRAPHS
 * numbered paragraphs, more than one screen ("slowly paced": at a third of
 * the usual speed).
 *
 * A non-streaming request is the chat's auto title (lib/assistant/title.ts,
 * prompt "Question: …"): it answers with the question's first line, so
 * titles stay what the specs typed, or with NAMED_TITLE for a question
 * containing "name me", so a spec can see a generated title arrive.
 */
export const NAMED_TITLE = "Named by the stub";

/** The question a title is asked for. */
const titledQuestion = (prompt: string) => prompt.split("\n")[1] ?? "";
const titleFor = (question: string) =>
  question.includes("name me") ? NAMED_TITLE : question;
const STEP_MS = 300;
const SLOW_WORDS = 100;
export const LONG_PARAGRAPHS = 60;
const LONG_ANSWER = Array.from(
  { length: LONG_PARAGRAPHS },
  (_, i) => `Paragraph ${i + 1} of the long answer.\n\n`
);
const FAST_ANSWER = [
  "The",
  " login",
  " lives",
  " in",
  " the",
  " auth",
  " module.",
];

type Part = { type?: string; text?: string };
type ChatMessage = { role?: string; content?: string | Part[] | null };

const TOOL_PREAMBLE = ["Checking", " the", " issues."];
// Held before the final text of a tool turn, so a spec can reliably observe
// the interim step (it folds away once the answer finishes).
const TOOL_FINAL_DELAY_MS = 1500;
const TOOL_FINAL = ["No", " issues", " match."];
// list_issues' strict schema: every field is present and nullable.
const LIST_ISSUES_ARGS = JSON.stringify({
  query: null,
  project: null,
  status: null,
  type: null,
  priority: null,
  assignee: null,
  reporter: null,
  labels: null,
  environment: null,
  created_from: null,
  created_to: null,
  updated_from: null,
  updated_to: null,
  sort: null,
  order: null,
  limit: null,
  offset: null,
});

// propose_jira_draft's strict schema: every field is required.
export const DRAFT_SUMMARY = "Add a retry to the ACME export";
const JIRA_DRAFT_ARGS = JSON.stringify({
  summary: DRAFT_SUMMARY,
  issueType: "Task",
  description: "The export fails once on a timeout; retry it before failing.",
  acceptanceCriteria: ["A timed-out export is retried once"],
});
const DRAFT_PREAMBLE = ["Drafting", " the", " ticket."];
const DRAFT_FINAL = ["The", " draft", " is", " ready."];

const SERVERS_PREAMBLE = ["Looking", " at", " the", " servers."];

const COMPARE_QUESTION = /compare (\S+) with (\S+)/;
const COMPARE_PREAMBLE = ["Reading", " both", " versions."];
export const COMPARE_ANSWER = "Both versions were read.";
// read_file's strict schema: every field is present and nullable.
const readFileArgs = (path: string, environment: string | null) =>
  JSON.stringify({
    path,
    start_line: null,
    end_line: null,
    environment,
    branch: null,
  });

const MERGE_QUESTION = /merge into excel(?: as (\S+))?/;
// How the question lists an upload (uploadsNote in lib/assistant/run-turn.ts).
const UPLOADED_FILE = /- file_id (\S+): /;
const MERGE_PREAMBLE = ["Merging", " the", " cases."];
export const MERGE_ANSWER = "The merged file has 4 rows.";
export const MERGED_FILENAME = "merged-cases.xlsx";
export const MERGED_ROW = ["TC-4", "Export an empty report", "New"];
// create_spreadsheet's strict schema: every field is present and nullable.
const mergeArgs = (fileId: string, filename: string) =>
  JSON.stringify({
    filename,
    sheets: [
      {
        name: "Cases",
        header: null,
        blocks: [
          {
            copy: {
              file_id: fileId,
              sheet: "Cases",
              from_row: 1,
              to_row: 3,
              columns: null,
            },
            rows: null,
            highlight: false,
          },
          { copy: null, rows: [MERGED_ROW], highlight: true },
        ],
      },
    ],
  });

const BAD_LINKS_QUESTION = /bad links for (.+)/;
/** A commit the bad links answer names. */
export const BAD_LINK_COMMIT = "1a2b3c4d";
const badLinksAnswer = (project: string) => [
  "Commit",
  ` [${BAD_LINK_COMMIT}](https://example.invalid)`,
  " changed",
  ` [${project}](https://acme).`,
];

function lastUserText(messages: ChatMessage[]): string {
  const last = messages.findLast((m) => m.role === "user");
  if (!last) return "";
  if (typeof last.content === "string") return last.content;
  return (last.content ?? []).map((p) => p.text ?? "").join("\n");
}

export type AssistantStub = {
  /** The base URL to configure as the provider's (ends in /v1). */
  baseUrl: string;
  /**
   * The question of every answer asked for, as the model got it: the typed
   * text with the notes the server adds to it. Titles are not counted.
   */
  questions: string[];
  /** The question of every title asked for. */
  titles: string[];
  close: () => Promise<void>;
};

export async function startAssistantStub(): Promise<AssistantStub> {
  const seenSlow = new Set<string>();
  const questions: string[] = [];
  const titles: string[] = [];
  const server: Server = createServer((req, res) => {
    if (req.method !== "POST" || !req.url?.endsWith("/chat/completions")) {
      res.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        messages?: ChatMessage[];
        model?: string;
        stream?: boolean;
      };
      const question = lastUserText(body.messages ?? []);
      if (!body.stream) {
        const titled = titledQuestion(question);
        titles.push(titled);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "chatcmpl-stub",
            object: "chat.completion",
            created: 0,
            model: body.model ?? "stub-model",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: titleFor(titled) },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 50,
              completion_tokens: 5,
              total_tokens: 55,
            },
          })
        );
        return;
      }
      questions.push(question);
      const slow =
        question.includes("slow") &&
        !question.includes("long answer") &&
        !seenSlow.has(question);
      if (slow) seenSlow.add(question);
      const messages = body.messages ?? [];
      const hasToolResult = messages.some((m) => m.role === "tool");
      const callsTool = question.includes("use a tool") && !hasToolResult;
      let words = slow
        ? Array.from({ length: SLOW_WORDS }, (_, i) => `word${i} `)
        : FAST_ANSWER;
      const callsDraft = question.includes("draft a ticket") && !hasToolResult;
      const badLinksFor = BAD_LINKS_QUESTION.exec(question)?.[1];
      const compares = COMPARE_QUESTION.exec(question);
      const callsServers =
        question.includes("list the servers") && !hasToolResult;
      const merge = MERGE_QUESTION.exec(question);
      if (question.includes("long answer")) words = LONG_ANSWER;
      else if (badLinksFor) words = badLinksAnswer(badLinksFor);
      else if (merge) words = hasToolResult ? [MERGE_ANSWER] : MERGE_PREAMBLE;
      else if (compares)
        words = hasToolResult ? [COMPARE_ANSWER] : COMPARE_PREAMBLE;
      else if (callsServers) words = SERVERS_PREAMBLE;
      else if (callsTool) words = TOOL_PREAMBLE;
      else if (question.includes("use a tool")) words = TOOL_FINAL;
      else if (callsDraft) words = DRAFT_PREAMBLE;
      else if (question.includes("draft a ticket")) words = DRAFT_FINAL;
      const toolCalls: { name: string; args: string }[] = [];
      if (callsTool) {
        toolCalls.push({ name: "list_issues", args: LIST_ISSUES_ARGS });
      } else if (callsServers) {
        toolCalls.push({ name: "list_servers", args: "{}" });
      } else if (callsDraft) {
        toolCalls.push({ name: "propose_jira_draft", args: JIRA_DRAFT_ARGS });
      } else if (merge && !hasToolResult) {
        const fileId = UPLOADED_FILE.exec(question)?.[1] ?? "";
        toolCalls.push({
          name: "create_spreadsheet",
          args: mergeArgs(fileId, merge[1] ?? MERGED_FILENAME),
        });
      } else if (compares && !hasToolResult) {
        const [, path = "", environment = ""] = compares;
        for (const version of [null, environment]) {
          toolCalls.push({
            name: "read_file",
            args: readFileArgs(path, version),
          });
        }
      }

      const chunk = (delta: object, finish: string | null = null) =>
        `data: ${JSON.stringify({
          id: "chatcmpl-stub",
          object: "chat.completion.chunk",
          created: 0,
          model: body.model ?? "stub-model",
          choices: [{ index: 0, delta, finish_reason: finish }],
        })}\n\n`;

      res.writeHead(200, {
        "content-type": "text/event-stream",
        "cache-control": "no-cache",
      });
      res.write(chunk({ role: "assistant", content: "" }));
      let index = 0;
      let timer: ReturnType<typeof setInterval> | undefined;
      const start = () => {
        timer = setInterval(
          () => {
            const word = words[index++];
            if (word !== undefined) {
              res.write(chunk({ content: word }));
              return;
            }
            clearInterval(timer);
            if (toolCalls.length > 0) {
              res.write(
                chunk({
                  tool_calls: toolCalls.map(({ name, args }, i) => ({
                    index: i,
                    id: `call_stub_${i + 1}`,
                    type: "function",
                    function: { name, arguments: args },
                  })),
                })
              );
            }
            res.write(chunk({}, toolCalls.length > 0 ? "tool_calls" : "stop"));
            res.write(
              `data: ${JSON.stringify({
                id: "chatcmpl-stub",
                object: "chat.completion.chunk",
                created: 0,
                model: body.model ?? "stub-model",
                choices: [],
                usage: {
                  prompt_tokens: 100,
                  completion_tokens: 20,
                  total_tokens: 120,
                },
              })}\n\n`
            );
            res.end("data: [DONE]\n\n");
          },
          slow ? STEP_MS : question.includes("slowly paced") ? 60 : 20
        );
      };
      const hold =
        hasToolResult && question.includes("use a tool")
          ? setTimeout(start, TOOL_FINAL_DELAY_MS)
          : undefined;
      if (!hold) start();
      res.on("close", () => {
        clearTimeout(hold);
        clearInterval(timer);
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    questions,
    titles,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
