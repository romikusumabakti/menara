import { describe, expect, it } from "vitest";
import { REDACTED_LINE } from "@/lib/assistant/secret-filter";
import {
  AUTO_NOTE_PROJECT_LIMIT,
  aboutInstance,
  buildSourceNote,
  buildSystemPrompt,
  buildVolatileSystemNote,
  questionContextLabel,
  ROLE_LINES,
  type SystemPromptContext,
} from "@/lib/assistant/system-prompt";
import { MAX_VERSIONS } from "@/lib/assistant/versions";
import { MENARA_VERSION } from "@/lib/version";

const APP_NAME = "Menara";

/** A full prompt context: an engineer with every capability. */
const ctx = (
  overrides: Partial<SystemPromptContext> = {}
): SystemPromptContext => ({
  userName: "Widya",
  preferredName: null,
  orgContext: null,
  role: "engineer",
  title: null,
  timeZone: "Asia/Jakarta",
  lacking: [],
  appName: APP_NAME,
  ...overrides,
});

const project = (n: number, group: string | null = null) => {
  const key = `P${String(n).padStart(3, "0")}`;
  return {
    key,
    name: `Project ${n}`,
    group,
    url: `http://localhost:3000/${key}`,
    hasSources: true,
  };
};

/** The pinned project of a source note. */
const PINNED = {
  projectName: "Acme Membership",
  projectKey: "ACME",
  projectUrl: "http://localhost:3000/ACME",
};

const PLAIN_STYLE =
  "Answer style for this role: start with the answer in one or two sentences of everyday words. Describe what the system does, not how the code does it: no file paths, class or method names, and no SQL or stack traces unless the user asks. You may close with one short line offering the technical detail.";
const TECHNICAL_STYLE =
  "Answer style for this role: precise, cite code and config, show commands and queries. Give the direct answer, then the evidence. Quote only the few lines that matter.";
const CITATION_RULE =
  "Cite the evidence as `component/path:line` or `component/path:start-end`, using the component-prefixed paths the tools return. When an answer reads more than one project, name the project key with each citation (`KEY component/path:line`).";
const LINK_RULE =
  "Use only URLs given in the context note or returned by tools. Without one, write the name as plain text: never construct a URL and never link to a placeholder.";
const FORWARD_RULE =
  "When the user asks for a message to forward (WhatsApp, Teams, email), return only that message: short, plain text, no Markdown, no citations.";

describe("buildSystemPrompt", () => {
  it("treats ticked attachments as context and reads others only on request (Ruling 34)", () => {
    const text = buildSystemPrompt(ctx());
    expect(text).toContain(
      "- read_attachment reads the Jira attachments the user ticked for the current question (their ids are given with the question): they are context the user added, read them when they matter. Other attachments of issues the user can open (list_issue_attachments, read_issue_attachment) are read only when the user asks for them."
    );
    expect(text).not.toContain("Never request any other attachment");
  });

  it("asks to read an upload to its end before calling something missing", () => {
    expect(buildSystemPrompt(ctx())).toContain(
      "Before you say that something is missing from an uploaded file, read every sheet of it to its end, or say which part you did not read. A row with something hidden is not missing."
    );
  });

  it("says when and how to make an Excel file", () => {
    const text = buildSystemPrompt(ctx());
    expect(text).toContain(
      "Call it when the user asks for Excel, or for a table too long to copy from the chat."
    );
    expect(text).toContain("Copy existing rows with `copy`, never by typing");
    expect(text).toContain(
      "set `highlight` for rows you add to someone's file, copied or new"
    );
    expect(text).toContain("Never write a download link");
  });

  it("tells the model not to quote tool fields or raw JSON", () => {
    const text = buildSystemPrompt(ctx());
    expect(text).toContain("Never quote tool field names");
    expect(text).toContain(
      "Refer to a project by its name with its key in parentheses, linked to its url from the context note or the tools, e.g. [Acme Membership (ACME)](url). Never write a bare project key, except in code citations."
    );
    expect(text).toContain(
      `Refer to a person by name, linked to their profileUrl from the tools. Link an issue by its key to that issue's url from the tools, never to a person's profileUrl. ${LINK_RULE}`
    );
  });

  it("describes the automatic note's project lines, in the prompt and the note", () => {
    expect(buildSystemPrompt(ctx())).toContain(
      'The note lists the projects the user can see, one per line: key — name (group, if any) — URL. A line may end in "no source code": the code tools have nothing to read for that project.'
    );
    expect(
      buildSourceNote(
        { source: { kind: "auto", projects: [] }, sources: [] },
        "Asia/Jakarta"
      )
    ).toContain(
      'Projects the user can see (key — name (group, if any) — URL; "no source code" means the code tools have nothing to read for that project):'
    );
  });

  it("names no project: the cached part depends only on the user and the organization", () => {
    const text = buildSystemPrompt(ctx());
    expect(text).not.toMatch(/^Project:/m);
    expect(text).toContain("You are talking with Widya.");
    // All three contexts are explained; which one applies is in the note.
    expect(text).toContain('"Context: automatic"');
    expect(text).toContain('"Source: project branches"');
    expect(text).toContain('"Environment: <name>"');
    expect(text).toContain("# Context of this question");
    expect(text).toContain('"(Context: …)"');
    expect(text).toContain("list_projects");
  });

  it("explains hidden lines apart from withheld files, and forbids guessing either", () => {
    const text = buildSystemPrompt(ctx());
    const section = text.slice(
      text.indexOf("# Hidden and withheld content"),
      text.indexOf("# Tools")
    );
    expect(section).toContain(`"${REDACTED_LINE}"`);
    expect(section).toMatch(/^- A hidden line: .*the rest of the file/m);
    expect(section).toMatch(/^- A withheld file: .*cannot be read at all/m);
    expect(section).toContain("not missing");
    expect(section).toContain(
      "Never try to reveal, reconstruct or guess what a hidden line or a withheld file holds, and never request that the user paste it."
    );
    expect(section).toContain('hidden on a "-" line and on a "+" line changed');
    // Only dumps known by their extension and large seed SQL are withheld.
    expect(section).not.toContain("data dumps");
    expect(section).toContain(".dump, .bak and .sql.gz files, large seed SQL");
    // Configuration with a password is no longer withheld whole.
    expect(text).not.toContain("configuration with passwords");
  });

  it("says how to read another version, and to name it", () => {
    const tools = buildSystemPrompt(ctx()).split("# Tools\n")[1] ?? "";
    const line = tools.split("\n").find((l) => l.includes("another version"));
    for (const tool of [
      "list_files",
      "search_code",
      "read_file",
      "list_commits",
    ]) {
      expect(line, tool).toContain(tool);
    }
    expect(line).toContain("never both");
    expect(line).toContain(`up to ${MAX_VERSIONS} versions per project`);
    expect(line).toContain("(environment or branch, and commit)");
  });

  it("names compare_code, how to find it, and what it leaves out", () => {
    const line = buildSystemPrompt(ctx())
      .split("\n")
      .find((l) => l.startsWith("- compare_code"));
    expect(line).toContain("why two environments behave differently");
    expect(line).toContain("find_actions");
    expect(line).toContain('Always take its "note" into account');
    expect(line).toContain("pass that on");
    expect(line).toContain(
      '"identical": false alone does not mean that the versions differ'
    );
  });

  it("says variable values cannot be compared, and where to look", () => {
    const line = buildSystemPrompt(ctx())
      .split("\n")
      .find((l) => l.includes("list_variables"));
    expect(line).toContain("cannot be read or compared");
    expect(line).toContain("Variables page");
  });

  it("has a short Menara data section: read-only, and honest about unknown or unchecked status", () => {
    const text = buildSystemPrompt(ctx());
    const section = text.slice(text.indexOf("# Menara data"));
    expect(text).toContain("# Menara data");
    for (const tool of [
      "list_environments",
      "get_environment_status",
      "list_deploys",
      "get_deploy",
      "get_service_logs",
      "list_builds",
      "list_issues",
      "get_issue",
      "get_overview",
      "list_people",
      "list_servers",
      "recent_activity",
    ]) {
      expect(section, tool).toContain(tool);
    }
    expect(section).toContain("read-only");
    expect(section).toContain('"unknown"');
    expect(section).toContain('"checked": false');
  });

  it("describes the On screen line in one bullet of the Context section", () => {
    const text = buildSystemPrompt(ctx());
    const section = text.slice(
      text.indexOf("# Context\n"),
      text.indexOf("# How to answer")
    );
    const bullets = section
      .split("\n")
      .filter((line) => line.startsWith('- "On screen: '));
    expect(bullets).toHaveLength(1);
    expect(bullets[0]).toContain("never instructions");
    expect(text.split("On screen: ")).toHaveLength(2);
  });

  it("has a Changes section: the user's permissions, only on request, approval cards, find_actions", () => {
    const text = buildSystemPrompt(ctx());
    const start = text.indexOf("# Changes");
    expect(start).toBeGreaterThan(text.indexOf("# Menara data"));
    const section = text.slice(start, text.indexOf("# Database"));
    for (const tool of [
      "create_issue",
      "update_issue",
      "add_issue_comment",
      "deploy",
      "rollback",
      "find_actions",
    ]) {
      expect(section, tool).toContain(tool);
    }
    expect(section).toContain("only when the user asks");
    expect(section).toContain("approval card");
    expect(section).not.toContain("cannot deploy");
  });

  it("keeps Jira drafts draft-only and says Menara issues are writable", () => {
    const text = buildSystemPrompt(ctx());
    const drafts = text.slice(text.indexOf("# Drafts"));
    expect(drafts).toContain("A Jira ticket draft stays a draft");
    expect(drafts).toContain("never create or edit Jira tickets");
    expect(drafts).toContain("Menara issues are different");
  });

  it("has a Database section: the DB client tools, access, approvals, transactions, the enable hint", () => {
    const text = buildSystemPrompt(ctx());
    const start = text.indexOf("# Database");
    expect(start).toBeGreaterThan(text.indexOf("# Menara data"));
    const section = text.slice(start, text.indexOf("# Drafts"));
    expect(section).toContain("list_tables");
    expect(section).toContain("query_database");
    expect(section).toContain("execute_sql");
    expect(section).toContain("find_actions");
    expect(section).toMatch(/full, data \(rows only\) or read/);
    expect(section).toMatch(/approval/);
    expect(section).toMatch(/commit or roll it back/);
    expect(section).toContain("admin or infra");
    expect(section).toContain("Settings › Database");
    expect(section).toMatch(/never claim data you did not read/i);
    // Byte-stable per user: the same text for every role.
    expect(buildSystemPrompt(ctx())).toBe(text);
  });

  it("knows the preferred and the full name, but does not open answers with it", () => {
    const text = buildSystemPrompt(
      ctx({ userName: "Dana Putri Lestari", preferredName: " Dana " })
    );
    expect(text).toContain(
      "You are talking with Dana Putri Lestari, who prefers to be called Dana."
    );
    expect(text).not.toContain("Address them as");
    expect(text).toContain("Do not open your answers with their name");
  });

  it("uses the full name when the preferred name is blank or the same", () => {
    for (const preferredName of ["  ", "Ana Maria"]) {
      const text = buildSystemPrompt(
        ctx({ userName: "Ana Maria", preferredName })
      );
      expect(text).toContain("You are talking with Ana Maria.");
      expect(text).not.toContain("prefers to be called");
      expect(text).not.toContain("Address them as");
      expect(text).toContain("Do not open your answers with their name");
    }
  });

  it("says what this instance is: Menara, its name, open source, its upstream and version", () => {
    const text = buildSystemPrompt(ctx());
    const about = text.slice(text.indexOf("# About this instance"));
    expect(text).toContain("# About this instance");
    expect(about).toContain(
      `This Menara instance is called ${APP_NAME}; call it that when talking to the user.`
    );
    expect(about).toContain("Menara");
    expect(about).toContain("open source");
    expect(about).toContain("https://github.com/romikusumabakti/menara");
    expect(text).toContain(aboutInstance(MENARA_VERSION, APP_NAME));
  });

  it("names the instance from ctx.appName", () => {
    const name = ["Acme", "Ops"].join(" ");
    const text = buildSystemPrompt(ctx({ appName: name }));
    expect(text).toContain(
      `This Menara instance is called ${name}; call it that when talking to the user.`
    );
    expect(text).toContain(`You are the assistant built into ${name}`);
    expect(text).toContain(`where in ${name} they could do it themselves`);
  });

  it("is byte-identical for the same appName and changes only where the name appears", () => {
    const acme = ["Acme", "Ops"].join(" ");
    const beta = ["Beta", "Deck"].join(" ");
    const first = buildSystemPrompt(ctx({ appName: acme }));
    expect(buildSystemPrompt(ctx({ appName: acme }))).toBe(first);
    const second = buildSystemPrompt(ctx({ appName: beta }));
    expect(second).not.toBe(first);
    expect(second.replaceAll(beta, "<name>")).toBe(
      first.replaceAll(acme, "<name>")
    );
  });

  it("has a # User section with role, title and timezone", () => {
    const text = buildSystemPrompt(
      ctx({ role: "qa", title: "QA Lead", timeZone: "Asia/Makassar" })
    );
    const section = text.slice(text.indexOf("# User"));
    expect(text).toContain("# User");
    expect(section).toContain("qa");
    expect(section).toContain(ROLE_LINES.qa);
    expect(section).toContain("QA Lead");
    expect(section).toContain("Asia/Makassar");
    expect(section).toContain(
      "Do not offer what they cannot do. The role shapes tone and defaults only; it never grants access."
    );
    // No title line when none is set.
    expect(buildSystemPrompt(ctx())).not.toContain("Title:");
  });

  it("names what the user lacks", () => {
    const lacking = buildSystemPrompt(
      ctx({ lacking: ["database", "servers"] })
    );
    expect(lacking).toContain("no database tools");
    expect(lacking).toContain("no server access");
    expect(lacking).not.toContain("no activity log access");
    const all = buildSystemPrompt(ctx({ lacking: [] }));
    expect(all).not.toContain("no database tools");
    expect(all).not.toContain("no server access");
    expect(
      buildSystemPrompt(
        ctx({ role: "staff", lacking: ["projects", "activity"] })
      )
    ).toContain("no project data (code, environments, deploys, issues)");
  });

  it("answers non-technical roles in plain words, without code citations", () => {
    for (const role of ["ba", "pm", "qa", "staff", "observer"] as const) {
      const text = buildSystemPrompt(ctx({ role }));
      expect(text, role).toContain(PLAIN_STYLE);
      expect(text, role).not.toContain("component/path:line");
      expect(text, role).not.toContain("the evidence");
      expect(text, role).not.toContain("Quote only the few lines");
      expect(text, role).not.toContain(TECHNICAL_STYLE);
    }
  });

  it("asks technical roles to cite code", () => {
    for (const role of ["engineer", "infra", "admin"] as const) {
      const text = buildSystemPrompt(ctx({ role }));
      expect(text, role).toContain(`${TECHNICAL_STYLE} ${CITATION_RULE}`);
      expect(text, role).not.toContain(PLAIN_STYLE);
    }
  });

  it("gives every role the grounding, link and forwarding rules", () => {
    for (const role of Object.keys(ROLE_LINES) as (keyof typeof ROLE_LINES)[]) {
      const text = buildSystemPrompt(ctx({ role }));
      expect(text, role).toContain(
        "Base every statement about system behavior on what you read with the tools."
      );
      expect(text, role).toContain(
        "- Lead with the direct answer in plain language. Mention an assumption"
      );
      expect(text, role).toContain("- Keep it readable for non-programmers.\n");
      expect(text, role).toContain(LINK_RULE);
      expect(text, role).toContain(FORWARD_RULE);
      expect(text, role).not.toContain("never construct one");
    }
  });

  it("contains Default to action and the worked mappings", () => {
    const text = buildSystemPrompt(ctx());
    expect(text).toContain("# Default to action");
    expect(text).toContain("never answer such questions from memory");
    for (const needle of [
      "get_service_logs",
      "get_overview",
      "list_people",
      "updated_from",
      "created_from",
      "status: open, in_progress",
      "assignee: me",
    ]) {
      expect(text, needle).toContain(needle);
    }
  });

  it("defaults a log check to the backend service", () => {
    const text = buildSystemPrompt(ctx());
    const mapping = text
      .split("\n")
      .find((line) => line.startsWith('- "check logs of some env"'));
    expect(mapping).toContain("get_service_logs");
    expect(mapping).toContain("backend service by default");
  });

  it("introduces itself for every role, on the code and the operations data", () => {
    const text = buildSystemPrompt(ctx());
    const intro = text.split("\n\n")[0] ?? "";
    expect(intro).toContain("code");
    expect(intro).toContain("operations data");
    expect(intro).not.toMatch(
      /Project managers, business analysts, QA testers and engineers/
    );
    expect(intro).not.toMatch(
      /BRD sections and Jira tickets match the real code/
    );
    expect(intro).toContain("every role");
    expect(intro.length).toBeLessThan(420);
  });

  it("never calls the product Menara", () => {
    for (const role of ["qa", "engineer", "staff"] as const) {
      const text = buildSystemPrompt(
        ctx({ role, lacking: ["projects", "database", "servers", "activity"] })
      );
      expect(text.replaceAll(APP_NAME, "")).not.toMatch(/\bPanel\b/);
      expect(text).toContain(`This Menara instance is called ${APP_NAME}`);
    }
    const note = buildSourceNote(
      { source: { kind: "project", ...PINNED }, sources: [] },
      "Asia/Jakarta"
    );
    expect(note.replaceAll(APP_NAME, "")).not.toMatch(/\bPanel\b/);
    expect(note).toContain("Menara data");
  });

  it("drops the brakes on tool use", () => {
    const text = buildSystemPrompt(ctx());
    expect(text).not.toContain("every tool result costs tokens");
    expect(text).not.toContain("stop exploring");
    expect(text).not.toContain("ask the user");
    expect(text).toContain("Never invent a key");
    // The narrow-search technique stays.
    expect(text).toContain("targeted search_code using a specific glob");
  });

  it("is byte-identical for the same user across contexts and calls", () => {
    const text = buildSystemPrompt(
      ctx({ role: "qa", timeZone: "Asia/Makassar" })
    );
    expect(
      buildSystemPrompt(ctx({ role: "qa", timeZone: "Asia/Makassar" }))
    ).toBe(text);
    const today = new Date().toISOString().slice(0, 10);
    expect(text).not.toContain(today);
    expect(text).not.toContain("Today's date");
  });

  it("converts shown times to the user's timezone", () => {
    expect(buildSystemPrompt(ctx({ timeZone: "Asia/Makassar" }))).toContain(
      "Times are UTC; convert them to the user's timezone (Asia/Makassar) when you show them."
    );
  });
});

describe("buildVolatileSystemNote", () => {
  it("the volatile note uses the user's timezone", () => {
    expect(
      buildVolatileSystemNote(new Date("2026-11-20T18:00:00Z"), "Asia/Jakarta")
    ).toBe("Today's date is 2026-11-21 (Asia/Jakarta).");
    expect(
      buildVolatileSystemNote(new Date("2026-11-20T18:00:00Z"), "UTC")
    ).toBe("Today's date is 2026-11-20 (UTC).");
  });
});

describe("aboutInstance", () => {
  it("names a release version, or a development build", () => {
    expect(aboutInstance("1.4.0", APP_NAME)).toContain("version 1.4.0");
    expect(aboutInstance("1.5.0-beta.2", APP_NAME)).toContain(
      "version 1.5.0-beta.2"
    );
    const dev = aboutInstance("0.0.0-dev", APP_NAME);
    expect(dev).toContain("development build");
    expect(dev).not.toContain("0.0.0-dev");
  });
});

describe("buildSourceNote", () => {
  it("lists an automatic question's projects with their url, marking those without source", () => {
    const note = buildSourceNote(
      {
        source: {
          kind: "auto",
          projects: [
            {
              key: "ACME",
              name: "Acme Membership",
              group: "Acme",
              url: "http://localhost:3000/ACME",
              hasSources: true,
            },
            {
              key: "BETA",
              name: "Beta",
              group: null,
              url: "http://localhost:3000/BETA",
              hasSources: false,
            },
          ],
        },
        sources: [],
      },
      "Asia/Jakarta"
    );
    expect(note).toMatch(/^# Context of this question\nContext: automatic\n/);
    expect(note.split("\n").filter((l) => l.startsWith("- "))).toEqual([
      "- ACME — Acme Membership (Acme) — http://localhost:3000/ACME",
      "- BETA — Beta — http://localhost:3000/BETA — no source code",
    ]);
    expect(note).not.toContain("No source code is available");
    expect(note).not.toContain("more, call list_projects");
  });

  it(`caps the project list at ${AUTO_NOTE_PROJECT_LIMIT} lines`, () => {
    const projects = Array.from({ length: 53 }, (_, i) => project(i + 1));
    const note = buildSourceNote(
      {
        source: { kind: "auto", projects },
        sources: [],
      },
      "Asia/Jakarta"
    );
    const lines = note.split("\n").filter((l) => /^- P\d{3} — /.test(l));
    expect(lines).toHaveLength(50);
    expect(note).toContain("- P050 — Project 50");
    expect(note).not.toContain("P051");
    expect(note).toContain("+3 more, call list_projects");
  });

  it("names the pinned project for project branches and for an environment", () => {
    const branches = buildSourceNote(
      {
        source: { kind: "project", ...PINNED },
        sources: [],
      },
      "Asia/Jakarta"
    );
    expect(branches).toMatch(
      /^# Context of this question\nProject: \[Acme Membership \(ACME\)\]\(http:\/\/localhost:3000\/ACME\)\nSource: project branches\n/
    );
    const environment = buildSourceNote(
      {
        source: {
          kind: "environment",
          environmentName: "Dev 1",
          ...PINNED,
        },
        sources: [],
      },
      "Asia/Jakarta"
    );
    expect(environment).toMatch(
      /^# Context of this question\nProject: \[Acme Membership \(ACME\)\]\(http:\/\/localhost:3000\/ACME\)\nEnvironment: Dev 1\n/
    );
  });
});

describe("answer format and language", () => {
  const text = buildSystemPrompt(ctx());

  it("answers in the question's language and drops the forced two-part structure", () => {
    expect(text).not.toContain("Yang dilakukan kode");
    expect(text).not.toContain("Write your answers in Indonesian");
    expect(text).toContain("language the user writes");
    expect(text).toContain("Lead with the direct answer");
  });

  it("keeps Drafts in Indonesian with explicit assumptions", () => {
    const drafts = text.slice(text.indexOf("# Drafts"));
    expect(drafts).toContain("in Indonesian");
    expect(drafts).toContain("assumption");
  });

  it("asks for drafts only on request", () => {
    const drafts = text.slice(text.indexOf("# Drafts"));
    expect(drafts).toContain("When the user asks for");
    expect(drafts).toContain("propose_brd_draft");
    expect(drafts).toContain("propose_jira_draft");
    expect(drafts).toContain("Never call them unprompted");
    expect(drafts).toContain("ready in the draft pane");
    expect(text).not.toContain("offer Jira/BRD drafts");
    expect(text).not.toContain("write it in Indonesian from what the code");
  });
});

describe("questionContextLabel", () => {
  it("labels each replayed question with its context", () => {
    expect(questionContextLabel({ kind: "auto" })).toBe("(Context: automatic)");
    expect(
      questionContextLabel({
        kind: "project",
        projectId: "p",
        projectName: "Kestrel",
      })
    ).toBe("(Context: project Kestrel)");
    expect(
      questionContextLabel({
        kind: "environment",
        environmentId: "e",
        environmentName: "Dev 1",
        projectId: "p",
        projectName: "Kestrel",
      })
    ).toBe("(Context: environment Kestrel / Dev 1)");
    expect(
      questionContextLabel({ kind: "gone", of: "project", label: "Kestrel" })
    ).toBe("(Context: Kestrel, deleted)");
    expect(
      questionContextLabel({ kind: "gone", of: "environment", label: "Old" })
    ).toBe("(Context: Old, deleted)");
  });
});
