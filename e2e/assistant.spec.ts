import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, type Locator, type Page, test } from "@playwright/test";
import ExcelJS from "exceljs";
import postgres from "postgres";
import { FILTER_VERSION } from "../lib/assistant/secret-filter";
import { ASSISTANT_CACHE } from "../playwright.config";
import {
  type AssistantStub,
  BAD_LINK_COMMIT,
  COMPARE_ANSWER,
  DRAFT_SUMMARY,
  LONG_PARAGRAPHS,
  MERGE_ANSWER,
  MERGED_FILENAME,
  MERGED_ROW,
  NAMED_TITLE,
  startAssistantStub,
} from "./assistant-stub";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// The assistant runs against a local stub of an OpenAI-compatible
// chat-completions API (e2e/assistant-stub.ts), started here on a free port.
// Never point it at a real provider: it costs money.
let stub: AssistantStub;
const KEY = "EASST";
const PROJECT_NAME = `E2E Assistant ${KEY}`;

test.beforeAll(async ({ browser, baseURL }) => {
  stub = await startAssistantStub();
  // The project is made here, not by a test, so no test depends on another
  // (or breaks on a CI retry). An existing one is fine.
  const context = await browser.newContext({
    baseURL,
    storageState: AUTH_FILE,
  });
  try {
    const projects = await context.request.get(
      "/api/project-catalog/list-projects"
    );
    const known = projects.ok() && (await projects.text()).includes(KEY);
    if (!known) {
      const created = await context.request.post(
        "/api/project-catalog/add-project",
        { data: { data: { name: PROJECT_NAME, key: KEY } } }
      );
      expect(created.ok()).toBe(true);
    }
  } finally {
    await context.close();
  }
});

test.afterAll(async () => {
  await stub.close();
});

test.beforeEach(async ({ page }) => {
  // Settings are instance-wide.
  const saved = await page.request.put("/api/assistant-settings", {
    data: {
      enabled: true,
      provider: "openai-compatible",
      baseUrl: stub.baseUrl,
      // A placeholder, the stub ignores it.
      apiKey: "e2e-stub-key",
      model: "stub-model",
      prices: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
      dailyCapUsd: 5,
    },
  });
  expect(((await saved.json()) as { success: boolean }).success).toBe(true);
});

const ASK = "Ask anything — type @ to pick a project";

test("an admin enables the assistant and gets a streamed answer", async ({
  page,
}) => {
  await page.goto("/en/assistant");
  await page.getByPlaceholder(ASK).fill("Where is login?");
  await page.getByRole("button", { name: "Send" }).click();

  await expect(page.getByText("lives in the auth module.")).toBeVisible({
    timeout: 30_000,
  });
  // Shown under an answer once it has finished streaming.
  await expect(page.getByRole("button", { name: "Copy answer" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Retry" })).toBeVisible();
});

test("a long answer is read from its start: the question stays in view", async ({
  page,
}) => {
  await page.goto("/en/assistant");
  // Twice: the second answer comes under a thread that already scrolls.
  for (const n of [1, 2]) {
    const question = `Give me long answer ${n} (${Date.now()})`;
    await page.getByPlaceholder(ASK).fill(question);
    await page.getByRole("button", { name: "Send" }).click();
    const thread = page.getByRole("log");
    await expect(
      page.getByText(`Paragraph ${LONG_PARAGRAPHS} of`, { exact: false })
    ).toHaveCount(n, { timeout: 30_000 });
    await expect(page.getByRole("button", { name: "Copy answer" })).toHaveCount(
      n
    );
    await expect(thread.getByText(question)).toBeInViewport();
    await expect(
      thread.getByText("Paragraph 1 of", { exact: false }).last()
    ).toBeInViewport();
  }
  const end = page.getByText(`Paragraph ${LONG_PARAGRAPHS} of`).last();
  await expect(end).not.toBeInViewport();
  await page.getByRole("button", { name: "Scroll to the end" }).click();
  await expect(end).toBeInViewport();
  // Opened again, the chat shows its last question and the answer's start.
  await page.reload();
  await expect(
    page.getByRole("log").getByText("Paragraph 1 of").last()
  ).toBeInViewport();
  await expect(end).not.toBeInViewport();

  // Asked again from the end of the thread, the new answer is read from its
  // start too: twice by Retry, then with the question edited.
  const answerStart = page.getByRole("log").getByText("Paragraph 1 of").last();
  for (const how of ["Retry", "Retry", "Edit question"]) {
    await page.getByRole("button", { name: "Scroll to the end" }).click();
    await expect(end).toBeInViewport();
    if (how === "Retry") {
      await page.getByRole("button", { name: "Retry" }).click();
    } else {
      const edit = page.getByRole("button", { name: how });
      await edit.click();
      await page
        .getByRole("textbox", { name: how })
        .fill(`Give me long answer 3 (${Date.now()})`);
      await page.getByRole("textbox", { name: how }).press("Enter");
    }
    // Exactly: a chat in the list may have "stop" in its title, and would
    // pass for the button before the old answer is gone.
    await expect(
      page.getByRole("button", { name: "Stop", exact: true })
    ).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy answer" })).toHaveCount(
      2,
      { timeout: 30_000 }
    );
    await expect(answerStart).toBeInViewport();
    await expect(end).not.toBeInViewport();
  }
});

test("a reader who scrolls while an answer streams is left alone", async ({
  page,
}) => {
  await page.goto("/en/assistant");
  await page
    .getByPlaceholder(ASK)
    .fill(`Give me long answer slowly paced ${Date.now()}`);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("Paragraph 25 of")).toBeAttached({
    timeout: 30_000,
  });
  const viewport = page.getByRole("region", { name: "Messages" });
  await viewport.hover();
  await page.mouse.wheel(0, 150);
  await expect
    .poll(() => viewport.evaluate((el) => el.scrollTop))
    .toBeGreaterThan(100);
  const top = await viewport.evaluate((el) => el.scrollTop);
  await expect(page.getByRole("button", { name: "Copy answer" })).toBeVisible({
    timeout: 30_000,
  });
  expect(await viewport.evaluate((el) => el.scrollTop)).toBe(top);
});

test("the composer is one group holding attach, context and send", async ({
  page,
}) => {
  await page.goto("/en/assistant");
  // The composer's group (the chat list's search field is one too).
  const group = page
    .locator("[data-slot=input-group]")
    .filter({ has: page.locator("textarea") });
  await expect(group).toHaveCount(1);
  await expect(group.locator("textarea")).toBeVisible();
  await expect(group.getByRole("button", { name: "Attach" })).toBeVisible();
  await expect(group.getByRole("button", { name: "Send" })).toBeVisible();
  await expect(group).toContainText("Automatic");
});

test("typing @ in the middle of the text opens the mention list", async ({
  page,
}) => {
  await page.goto("/en/assistant");
  const box = page.getByPlaceholder(ASK);
  await box.fill("Where is login in @E2E");
  await expect(
    page.getByRole("listbox", { name: "Projects and environments" })
  ).toBeVisible();
  await expect(page.getByRole("option", { name: PROJECT_NAME })).toBeVisible();
});

test("Stop ends a slow answer with a Stopped note, and Retry answers again", async ({
  page,
}) => {
  await page.goto("/en/assistant");
  await page.getByPlaceholder(ASK).fill("Explain the slow path");
  await page.getByRole("button", { name: "Send" }).click();

  // Streaming has begun: some of the slow text is on screen.
  await expect(page.getByText("word0")).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Stop", exact: true }).click();

  await expect(page.getByText("Stopped", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Send" })).toBeVisible();

  await page.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByText("lives in the auth module.")).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByText("Stopped", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Copy answer" })).toBeVisible();
});

test("a tool turn streams its preamble, shows the tool step, then the answer collapsed", async ({
  page,
}) => {
  await page.goto("/en/assistant");
  await page.getByPlaceholder(ASK).fill("please use a tool");
  await page.getByRole("button", { name: "Send" }).click();

  // The stub holds the final text back, so the interim step is observable:
  // its muted text and the tool's chip (toolLabels.list_issues).
  await expect(
    page.locator("[data-step-text]").getByText("Checking the issues.")
  ).toBeVisible({ timeout: 30_000 });
  await expect(page.locator("[data-tool-chip]")).toHaveText("Issues");
  await expect(page.getByText("No issues match.")).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByRole("button", { name: "Copy answer" })).toBeVisible();

  // Finished: the steps fold away, and the toggle brings them back.
  const toggle = page.getByRole("button", { name: /^1 step/ });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(page.getByText("Checking the issues.")).toBeHidden();
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await expect(
    page.locator("[data-step-text]").getByText("Checking the issues.")
  ).toBeVisible();
  await expect(page.locator("[data-tool-chip]")).toHaveText("Issues");
});

test("asking for a ticket draft saves it and offers it in the draft pane", async ({
  page,
}) => {
  await page.goto("/en/assistant");
  await page.getByPlaceholder(ASK).fill("please draft a ticket for the export");
  await page.getByRole("button", { name: "Send" }).click();

  await expect(page.getByText("The draft is ready.")).toBeVisible({
    timeout: 30_000,
  });
  const chip = page.locator("[data-draft-chip]");
  await expect(chip).toContainText("Draft ready");

  // The answer streamed in this page, so the pane opens on its draft by itself.
  const selected = page.locator("article[data-selected]");
  await expect(selected).toBeVisible();
  await expect(selected.getByLabel("Summary")).toHaveValue(DRAFT_SUMMARY);

  // An answer read on a later visit does not open the pane: the chip does.
  await page.reload();
  await expect(chip).toContainText("Draft ready");
  await expect(page.locator("article[data-selected]")).toHaveCount(0);
  await chip.getByRole("button", { name: "Open draft" }).click();
  await expect(selected).toBeVisible();
  await expect(selected.getByLabel("Summary")).toHaveValue(DRAFT_SUMMARY);
});

// A mention in the middle of the text pins its project as the question's
// context: the sent request carries it, wherever the @word sat.
for (const how of ["click", "Enter"] as const) {
  test(`picking a mention mid-sentence by ${how} sends that project as the context`, async ({
    page,
  }) => {
    await page.goto("/en/assistant");
    const box = page.getByPlaceholder(ASK);
    await box.fill(`ringkas @${KEY}`);
    const option = page.getByRole("option", { name: PROJECT_NAME });
    await expect(option).toBeVisible();
    if (how === "click") await option.click();
    else await box.press("Enter");
    await box.pressSequentially(" singkat");
    // The pick adds its own trailing space, so the typed one makes two.
    await expect(box).toHaveValue(`ringkas @${PROJECT_NAME}  singkat`);

    const sent = page.waitForRequest(
      (r) =>
        r.method() === "POST" && r.url().endsWith("/api/assistant/send-message")
    );
    await page.getByRole("button", { name: "Send" }).click();
    const body = (await sent).postDataJSON() as {
      context: { kind: string; projectId?: string };
    };
    expect(body.context.kind).toBe("project");
    const list = await page.request.get("/api/project-catalog/list-projects");
    const projects = (await list.json()) as { id: string; key: string }[];
    const projectId = projects.find((p) => p.key === KEY)?.id;
    expect(projectId).toBeDefined();
    expect(body.context.projectId).toBe(projectId);
    await expect(page.getByText("lives in the auth module.")).toBeVisible({
      timeout: 30_000,
    });
  });
}

// The caret goes back into the middle of text already there: the mention is
// typed and picked between two words, and the text around it stays.
test("picking a mention typed between existing words keeps the text around it", async ({
  page,
}) => {
  await page.goto("/en/assistant");
  const box = page.getByPlaceholder(ASK);
  await box.fill("ringkas  singkat");
  // Between the two spaces.
  await box.evaluate((el: HTMLTextAreaElement) => {
    el.focus();
    el.setSelectionRange(8, 8);
  });
  await box.pressSequentially(`@${KEY}`);
  await page.getByRole("option", { name: PROJECT_NAME }).click();
  // The pick adds its own trailing space; the second original one follows.
  await expect(box).toHaveValue(`ringkas @${PROJECT_NAME}  singkat`);

  const sent = page.waitForRequest(
    (r) =>
      r.method() === "POST" && r.url().endsWith("/api/assistant/send-message")
  );
  await page.getByRole("button", { name: "Send" }).click();
  const body = (await sent).postDataJSON() as {
    text: string;
    context: { kind: string; projectId?: string };
  };
  expect(body.text).toBe(`ringkas @${PROJECT_NAME}  singkat`);
  const list = await page.request.get("/api/project-catalog/list-projects");
  const projects = (await list.json()) as { id: string; key: string }[];
  expect(body.context).toEqual({
    kind: "project",
    projectId: projects.find((p) => p.key === KEY)?.id,
  });
  await expect(page.getByText("lives in the auth module.")).toBeVisible({
    timeout: 30_000,
  });
});

test("switching chats keeps each chat's unsent text and context", async ({
  page,
}) => {
  await page.goto("/en/assistant");
  // A chat of its own, so the test doesn't lean on the others.
  // Unique per run: the title is how the chat is found again, and a retry or
  // a reused database holds earlier runs' chats.
  const title = `Seed the switch chat ${Date.now()}`;
  await page.getByPlaceholder(ASK).fill(title);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText("lives in the auth module.")).toBeVisible({
    timeout: 30_000,
  });
  await expect(page.getByRole("button", { name: "Copy answer" })).toBeVisible();

  const box = page.getByPlaceholder(ASK);
  await box.fill(`draft @${KEY}`);
  await page.getByRole("option", { name: PROJECT_NAME }).click();
  await box.pressSequentially("kept");
  const text = await box.inputValue();
  const chip = page.getByRole("combobox", { name: /^Context: / });
  const chipName = await chip.getAttribute("aria-label");
  expect(chipName).toContain(PROJECT_NAME);

  await page.getByRole("button", { name: "New chat" }).click();
  await expect(box).toHaveValue("");
  await expect(chip).toHaveAttribute("aria-label", "Context: Automatic");

  await page
    .getByRole("navigation", { name: "Chats" })
    .getByText(title)
    .click();
  await expect(box).toHaveValue(text);
  await expect(chip).toHaveAttribute("aria-label", chipName as string);
});

const ANSWER = "lives in the auth module.";
const chatList = (page: import("@playwright/test").Page) =>
  page.getByRole("navigation", { name: "Chats" });

/** Asks `question` in the open composer and waits for the stub's answer. */
async function ask(page: import("@playwright/test").Page, question: string) {
  await page.getByPlaceholder(ASK).fill(question);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByText(ANSWER)).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("button", { name: "Copy answer" })).toBeVisible();
}

test("Home's box is New chat's: its draft carries over, and a send opens the chat", async ({
  page,
}) => {
  await page.goto("/en");
  const box = page.getByPlaceholder(ASK);
  // The whole box is the Assistant's composer group.
  await expect(
    page.locator("[data-slot=input-group]").filter({ has: box })
  ).toContainText("Automatic");
  const draft = `Home draft ${Date.now()}`;
  await box.fill(draft);
  // New chat beside the page is the same one; the shortcut closes it again.
  await box.press("Control+j");
  const sideBox = page
    .getByRole("complementary", { name: "Assistant" })
    .getByPlaceholder(ASK);
  await expect(sideBox).toBeFocused();
  await expect(sideBox).toHaveValue(draft);
  await sideBox.press("Control+j");
  await expect(sideBox).toHaveCount(0);
  await expect(box).toBeFocused();
  // In-app navigation (drafts live in the tab's memory, not across reloads).
  await page.getByRole("link", { name: "Assistant", exact: true }).click();
  await expect(page).toHaveURL(/\/en\/assistant$/);
  await expect(page.getByPlaceholder(ASK)).toHaveValue(draft);

  await page.goto("/en");
  const question = `Asked from Home ${Date.now()}`;
  await page.getByPlaceholder(ASK).fill(question);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page).toHaveURL(/\/en\/assistant\?c=/);
  await expect(page.getByText(ANSWER)).toBeVisible({ timeout: 30_000 });
  await expect(chatList(page).getByText(question)).toBeVisible();
  // Sent: New chat's draft is empty again.
  await page.getByRole("button", { name: "New chat" }).click();
  await expect(page.getByPlaceholder(ASK)).toHaveValue("");
});

test("beside an issue, a question is labeled with it and links back to it", async ({
  page,
}) => {
  const projects = (await (
    await page.request.get("/api/project-catalog/list-projects")
  ).json()) as { id: string; key: string }[];
  const created = await page.request.post("/api/issues/create-issue", {
    data: {
      data: {
        projectId: projects.find((p) => p.key === KEY)?.id,
        title: `Export stops halfway ${Date.now()}`,
      },
    },
  });
  expect(created.ok()).toBe(true);
  await page.goto(`/en/${KEY}/issues`);
  await page.getByRole("link", { name: /Export stops halfway/ }).click();
  await expect(page).toHaveURL(/\/issues\/\d+$/);
  const path = new URL(page.url()).pathname;
  const key = `${KEY}-${path.split("/").pop()}`;

  await page.keyboard.press("Control+j");
  const side = page.getByRole("complementary", { name: "Assistant" });
  const box = side.getByPlaceholder(ASK);
  await expect(box).toBeFocused();
  const chip = side.locator("[data-subject-chip]");
  await expect(chip).toHaveText(key);
  await expect(
    side.getByRole("combobox", { name: `Context: ${PROJECT_NAME}` })
  ).toBeVisible();
  await box.fill("Why does this stop?");
  await box.press("Enter");
  const asked = side.locator("[data-question-subject]");
  await expect(asked.getByRole("link", { name: key })).toHaveAttribute(
    "href",
    path
  );
  await expect(side.getByText(ANSWER)).toBeVisible({ timeout: 30_000 });
  // Kept for the next question, until the page shows no one object.
  await expect(chip).toHaveText(key);
  await page
    .getByRole("link", { name: "Projects", exact: true })
    .first()
    .click();
  await expect(page).toHaveURL(/\/en\/projects$/);
  await expect(chip).toHaveCount(0);

  // The link of the question goes back; the full page takes the label along.
  await asked.getByRole("link", { name: key }).click();
  await expect(chip).toHaveText(key);
  await side.getByRole("button", { name: "Open full page" }).click();
  await expect(page).toHaveURL(/\/en\/assistant\?c=/);
  await expect(page.locator("[data-subject-chip]")).toHaveText(key);
  await page.getByRole("button", { name: `Remove label ${key}` }).click();
  await expect(page.locator("[data-subject-chip]")).toHaveCount(0);
});

test("a question about an issue deleted meanwhile is kept, and can be sent without its label", async ({
  page,
}) => {
  const projects = (await (
    await page.request.get("/api/project-catalog/list-projects")
  ).json()) as { id: string; key: string }[];
  const title = `Totals are off by one ${Date.now()}`;
  const created = await page.request.post("/api/issues/create-issue", {
    data: {
      data: { projectId: projects.find((p) => p.key === KEY)?.id, title },
    },
  });
  const id = ((await created.json()) as { data: { id: string } }).data.id;
  await page.goto(`/en/${KEY}/issues`);
  await page.getByRole("link", { name: title }).click();
  await expect(page).toHaveURL(/\/issues\/\d+$/);
  await page.keyboard.press("Control+j");
  const side = page.getByRole("complementary", { name: "Assistant" });
  const box = side.getByPlaceholder(ASK);
  await expect(side.locator("[data-subject-chip]")).toBeVisible();

  // By someone else: this page hears of it only when it refetches.
  const deleted = await page.request.post("/api/issues/delete-issue", {
    data: { id },
  });
  expect(deleted.ok()).toBe(true);
  await box.fill("Why is it still open?");
  await box.press("Enter");
  await expect(side.getByText(/^Not sent: .* may have been/)).toBeVisible();
  await expect(box).toHaveValue("Why is it still open?");
  // Only the page is gone, not the app around it.
  await expect(
    page.getByRole("heading", { name: "Page not found" })
  ).toBeVisible();
  await expect(side.locator("[data-subject-chip]")).toHaveCount(0);

  await box.press("Enter");
  await expect(side.getByText(ANSWER)).toBeVisible({ timeout: 30_000 });
});

test("a pinned chat moves to Pinned, and search finds a chat by its text", async ({
  page,
}) => {
  await page.goto("/en/assistant");
  const title = `Pin me ${Date.now()}`;
  await ask(page, title);
  const row = chatList(page).getByRole("listitem").filter({ hasText: title });
  await row.hover();
  await row.getByRole("button", { name: "Chat actions" }).click();
  await page.getByRole("menuitem", { name: "Pin" }).click();
  const pinned = chatList(page)
    .locator("section")
    .filter({ has: page.getByRole("heading", { name: "Pinned" }) });
  await expect(pinned.getByText(title)).toBeVisible();

  // The answer's text matches too; the title alone is unique to this run.
  const search = chatList(page).getByRole("searchbox", {
    name: "Search chats",
  });
  await search.fill(title.toUpperCase());
  await expect(chatList(page).getByRole("heading")).toHaveCount(0);
  await expect(chatList(page).getByRole("listitem")).toHaveCount(1);
  await expect(chatList(page).getByText(title)).toBeVisible();
  await search.press("Escape");
  await expect(pinned.getByText(title)).toBeVisible();

  // Unpinned again, so later runs start from the same list.
  await row.hover();
  await row.getByRole("button", { name: "Chat actions" }).click();
  await page.getByRole("menuitem", { name: "Unpin" }).click();
  await expect(pinned).toHaveCount(0);
});

test("an answer's bad link shows as text, and its project link opens the project", async ({
  page,
}) => {
  const project = `${PROJECT_NAME} (${KEY})`;
  await page.goto("/en/assistant");
  await page.getByPlaceholder(ASK).fill(`bad links for ${project}`);
  await page.getByRole("button", { name: "Send" }).click();
  await expect(page.getByRole("button", { name: "Copy answer" })).toBeVisible({
    timeout: 30_000,
  });

  await expect(
    page.getByText(`Commit ${BAD_LINK_COMMIT} changed`)
  ).toBeVisible();
  await expect(page.getByRole("link", { name: BAD_LINK_COMMIT })).toHaveCount(
    0
  );
  await page.getByRole("link", { name: project, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/${KEY}(?:[/?]|$)`));
});

test("a rating can change, and keeps its comment until it changes or is cleared", async ({
  page,
}) => {
  await page.goto("/en/assistant");
  await ask(page, `Rate this ${Date.now()}`);
  const up = page.getByRole("button", { name: "Good answer" });
  const down = page.getByRole("button", { name: "Bad answer" });
  const reopen = page.getByRole("button", { name: "Comment on this answer" });
  const field = page.getByRole("textbox", {
    name: "What was wrong? (optional)",
  });

  await down.click();
  await expect(down).toHaveAttribute("aria-pressed", "true");
  await expect(field).toBeFocused();
  await field.fill("It names the wrong module");
  await page.getByRole("dialog").getByRole("button", { name: "Send" }).click();
  await expect(field).toHaveCount(0);
  await expect(down).toBeFocused();

  await page.reload();
  await expect(down).toHaveAttribute("aria-pressed", "true");
  await reopen.click();
  await expect(field).toHaveValue("It names the wrong module");
  await page.keyboard.press("Escape");
  await expect(reopen).toBeFocused();

  const changed = page.waitForResponse("**/api/assistant/rate-answer");
  await up.click();
  expect((await changed).ok()).toBe(true);
  await page.reload();
  await expect(up).toHaveAttribute("aria-pressed", "true");
  await expect(down).toHaveAttribute("aria-pressed", "false");
  await expect(reopen).toHaveCount(0);

  const lowered = page.waitForResponse("**/api/assistant/rate-answer");
  await down.click();
  expect((await lowered).ok()).toBe(true);
  await expect(up).toHaveAttribute("aria-pressed", "false");
  await expect(field).toHaveValue("");
  await page.keyboard.press("Escape");
  await expect(field).toHaveCount(0);

  const cleared = page.waitForResponse("**/api/assistant/rate-answer");
  await down.click();
  expect((await cleared).ok()).toBe(true);
  await page.reload();
  await expect(down).toHaveAttribute("aria-pressed", "false");
  await expect(reopen).toHaveCount(0);
});

test("a temporary chat is badged and never listed or found", async ({
  page,
}) => {
  await page.goto("/en/assistant");
  await page.getByRole("button", { name: "Temporary chat" }).click();
  await expect(
    page.getByRole("heading", { name: "Temporary chat" })
  ).toBeVisible();
  const question = `Off the record ${Date.now()}`;
  await ask(page, question);
  await expect(page.locator("[data-temporary-badge]")).toHaveText("Temporary");
  await expect(chatList(page).getByText(question)).toHaveCount(0);
  await chatList(page)
    .getByRole("searchbox", { name: "Search chats" })
    .fill(question);
  await expect(chatList(page).getByText("No chats found.")).toBeVisible();
  await page.reload();
  await expect(page.locator("[data-temporary-badge]")).toHaveText("Temporary");
  await expect(chatList(page).getByText(question)).toHaveCount(0);
});

test("the generated title shows in the list without a reload", async ({
  page,
}) => {
  await page.goto("/en/assistant");
  await ask(page, `Please name me ${Date.now()}`);
  await expect(
    chatList(page).locator('button[aria-current="true"]')
  ).toHaveText(NAMED_TITLE, { timeout: 30_000 });
});

test("Ctrl+Shift+O leaves the open chat for a new one", async ({ page }) => {
  await page.goto("/en/assistant");
  await ask(page, `Before the shortcut ${Date.now()}`);
  await expect(page).toHaveURL(/\?c=/);
  await page.keyboard.press("Control+Shift+O");
  await expect(page).not.toHaveURL(/\?c=/);
  await expect(
    page.getByRole("heading", { name: "What can I help with?" })
  ).toBeVisible();
  await expect(page.getByPlaceholder(ASK)).toBeFocused();
});

for (const path of ["/en", "/en/assistant"]) {
  test(`on ${path} the drop overlay covers exactly the input box, and the box's blank space focuses the text`, async ({
    page,
  }) => {
    await page.goto(path);
    const box = page.getByPlaceholder(ASK);
    const group = page.locator("[data-slot=input-group]").filter({ has: box });
    await expect(group).toBeVisible();
    await box.evaluate((el) => (el as HTMLTextAreaElement).blur());
    // Blank space in the toolbar row, just left of Send.
    const bounds = await group.boundingBox();
    if (!bounds) throw new Error("no bounds");
    await page.mouse.click(
      bounds.x + bounds.width / 2,
      bounds.y + bounds.height - 12
    );
    await expect(box).toBeFocused();

    const files = await page.evaluateHandle(() => {
      const transfer = new DataTransfer();
      transfer.items.add(new File(["x"], "a.txt", { type: "text/plain" }));
      return transfer;
    });
    await group.dispatchEvent("dragenter", { dataTransfer: files });
    const overlay = group.getByText("Drop files to attach them");
    await expect(overlay).toBeVisible();
    const covered = await overlay.boundingBox();
    expect(covered).not.toBeNull();
    // Inside the box's border, the same rounded corners.
    expect(Math.abs((covered?.x ?? 0) - bounds.x)).toBeLessThanOrEqual(2);
    expect(Math.abs((covered?.width ?? 0) - bounds.width)).toBeLessThanOrEqual(
      2
    );
    expect(
      Math.abs((covered?.height ?? 0) - bounds.height)
    ).toBeLessThanOrEqual(2);
    const radius = await overlay.evaluate(
      (el) => getComputedStyle(el).borderTopLeftRadius
    );
    const groupRadius = await group.evaluate(
      (el) => getComputedStyle(el).borderTopLeftRadius
    );
    expect(radius).toBe(groupRadius);
    expect(groupRadius).not.toBe("0px");
  });
}

/** The open "Sources" of the only answer on the page. */
async function openSources(page: Page, label: string): Promise<Locator> {
  const toggle = page.getByRole("button", { name: label, exact: true });
  await expect(toggle).toHaveCount(1);
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  const shown = page.locator("[data-slot=collapsible-content]").filter({
    // The heading of its first list: "Code", "الشيفرة".
    has: page.getByText(label === "Sources" ? "Code" : "الشيفرة", {
      exact: true,
    }),
  });
  await expect(shown).toBeVisible();
  return shown;
}

/** The left edges of `parts` of an element's text, as drawn. */
const leftEdges = (element: Locator, parts: string[]) =>
  element.evaluate((el, wanted) => {
    const nodes: Text[] = [];
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) nodes.push(walker.currentNode as Text);
    return wanted.map((part) => {
      const node = nodes.find((n) => n.data.includes(part));
      if (!node) throw new Error(`"${part}" is not one text`);
      const range = document.createRange();
      const at = node.data.indexOf(part);
      range.setStart(node, at);
      range.setEnd(node, at + part.length);
      return range.getBoundingClientRect().left;
    });
  }, parts);

/** `parts` are drawn from left to right in this order. */
async function expectLeftToRight(element: Locator, parts: string[]) {
  const edges = await leftEdges(element, parts);
  expect(edges).toEqual([...edges].sort((a, b) => a - b));
  expect(new Set(edges).size).toBe(parts.length);
}

test.describe("an answer that read two versions", () => {
  // Unique per run, so a reused server takes a rerun.
  const RUN = Math.random().toString(36).slice(2, 6);
  const COMPONENT = `compass-${RUN}`;
  const PATH = `${COMPONENT}/src/app.ts`;
  // Different lengths, so the range read tells which version a file is from.
  const OWN = { name: `Compass QA ${RUN}`, sha: "a1".repeat(20), lines: 2 };
  const OTHER = {
    created: `Compass UAT ${RUN}`,
    // Renamed after it was made, so its slug no longer gives the name away.
    name: `Compass Trial ${RUN}`,
    sha: "b2".repeat(20),
    lines: 5,
  };
  let otherSlug = "";
  let sql: ReturnType<typeof postgres> | undefined;

  test.beforeAll(async ({ request }) => {
    const list = await request.get("/api/project-catalog/list-projects");
    const projectId = (
      (await list.json()) as { id: string; key: string }[]
    ).find((p) => p.key === KEY)?.id;
    expect(projectId).toBeDefined();
    const server = await request.post("/api/servers/create-server", {
      data: {
        data: {
          name: `E2E compass server ${RUN}`,
          host: "192.0.2.40",
          username: "ops",
          password: "secret",
        },
      },
    });
    expect(server.ok()).toBe(true);
    const serverId = ((await server.json()) as { data: { id: string } }).data
      .id;
    const db = postgres(process.env.DATABASE_URL ?? "", {
      max: 1,
      onnotice: () => {},
    });
    sql = db;
    const [connection] = await db<{ id: string }[]>`
      insert into ci_connections
        (name, provider, forge, base_url, forge_username, forge_token)
      values
        (${`E2E compass CI ${RUN}`}, 'woodpecker', 'bitbucket',
         'https://ci.example.com', 'e2e', 'e2e-not-a-secret')
      returning id`;
    await db`
      insert into app_components
        (component_key, ci_connection_id, repo_full_name, bundle_image, notify_secret)
      values
        (${COMPONENT}, ${connection?.id ?? ""}, ${`acme/${COMPONENT}`},
         ${`${COMPONENT}-deploy`}, 'e2e-not-a-secret')`;

    /** An environment that runs `sha`, whose snapshot is already cached. */
    const deployed = async (
      name: string,
      port: number,
      sha: string,
      lines: number
    ) => {
      const created = await request.post(
        "/api/environments/create-environment",
        {
          data: {
            data: {
              projectId,
              name,
              host: `192.0.2.40:${port}`,
              url: `https://compass-${port}.example.com`,
              dbServerId: serverId,
              dbServiceType: "docker",
              dbServiceName: "db",
              dbType: "postgres",
              dbName: "app",
              dbBackupPath: "/backups",
              backendServerId: serverId,
              backendServiceType: "docker",
              backendServiceName: "api",
              frontendServerId: serverId,
              frontendServiceType: "docker",
              frontendServiceName: "web",
            },
          },
        }
      );
      expect(created.ok()).toBe(true);
      const { id, slug } = (
        (await created.json()) as { data: { id: string; slug: string } }
      ).data;
      const [target] = await db<{ id: string }[]>`
        insert into deploy_targets
          (environment_id, component_key, server_id, source_branch, kind, deploy_dir, services)
        values
          (${id}, ${COMPONENT}, ${serverId}, 'main', 'compose', '/srv/compass', ${["web"]})
        returning id`;
      const [build] = await db<{ id: string }[]>`
        insert into builds (component_key, branch, tag, commit_sha, received_at)
        values (${COMPONENT}, 'main', ${`v${port}`}, ${sha}, ${new Date()})
        returning id`;
      await db`
        insert into deployments
          (target_id, environment_id, tag, trigger, status, build_id, finished_at)
        values
          (${target?.id ?? ""}, ${id}, ${`v${port}`}, 'manual', 'success',
           ${build?.id ?? ""}, ${new Date()})`;
      const dir = join(ASSISTANT_CACHE, `acme__${COMPONENT}`, sha);
      await mkdir(join(dir, "src"), { recursive: true });
      await writeFile(
        join(dir, "src/app.ts"),
        `export const port = ${port};\n`.repeat(lines)
      );
      await writeFile(join(dir, ".withheld.json"), "[]");
      await writeFile(join(dir, ".redacted.json"), "{}");
      await writeFile(join(dir, ".used"), "");
      await writeFile(join(dir, ".ready"), String(FILTER_VERSION));
      return { id, slug };
    };
    await deployed(OWN.name, 8080, OWN.sha, OWN.lines);
    const other = await deployed(OTHER.created, 8081, OTHER.sha, OTHER.lines);
    otherSlug = other.slug;
    await db`update environments set name = ${OTHER.name} where id = ${other.id}`;
  });

  test.afterAll(async () => {
    await rm(join(ASSISTANT_CACHE, `acme__${COMPONENT}`), {
      recursive: true,
      force: true,
    });
    // beforeAll may have failed before it connected.
    if (!sql) return;
    try {
      await sql`delete from environments where name in (${OWN.name}, ${OTHER.name}, ${OTHER.created})`;
      await sql`delete from app_components where component_key = ${COMPONENT}`;
      await sql`delete from ci_connections where name = ${`E2E compass CI ${RUN}`}`;
      await sql`delete from servers where name = ${`E2E compass server ${RUN}`}`;
    } finally {
      await sql.end();
    }
  });

  test("lists both under Sources by environment, in English and Arabic", async ({
    page,
  }) => {
    await page.goto("/en/assistant");
    const box = page.getByPlaceholder(ASK);
    await box.fill(`compare ${PATH} with ${otherSlug} @${RUN}`);
    await page.getByRole("option", { name: OWN.name }).click();
    await page.getByRole("button", { name: "Send" }).click();
    await expect(page.getByText(COMPARE_ANSWER)).toBeVisible({
      timeout: 30_000,
    });
    await expect(
      page.getByRole("button", { name: "Copy answer" })
    ).toBeVisible();

    const check = async (shown: Locator) => {
      const own = shown.getByRole("listitem").filter({ hasText: "@ a1a1a1a" });
      const other = shown
        .getByRole("listitem")
        .filter({ hasText: "@ b2b2b2b" });
      await expect(own).toHaveCount(1);
      await expect(other).toHaveCount(1);
      await expect(own).toContainText(`acme/${COMPONENT} @ a1a1a1a${OWN.name}`);
      await expect(other).toContainText(`${OTHER.name} (${otherSlug}) · `);
      const files = shown.getByRole("listitem").filter({ hasText: PATH });
      await expect(files).toHaveCount(2);
      expect((await files.allTextContents()).sort()).toEqual(
        [
          `${PATH}:1-${OWN.lines}`,
          `${otherSlug}: ${PATH}:1-${OTHER.lines}`,
        ].sort()
      );
      return { other, otherFile: files.filter({ hasText: `${otherSlug}: ` }) };
    };
    await check(await openSources(page, "Sources"));

    await page.goto(page.url().replace("/en/", "/ar/"));
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    const { other, otherFile } = await check(
      await openSources(page, "المصادر")
    );
    await expectLeftToRight(otherFile, [
      `${otherSlug}:`,
      PATH,
      `:1-${OTHER.lines}`,
    ]);
    // The name and its slug keep their order, and the state follows them on
    // the left, as Arabic reads.
    await expectLeftToRight(other, ["نُشر", OTHER.name, otherSlug]);
  });

  // A branch's head comes from Bitbucket, which the suite never asks, so this
  // answer is a stored one, served to the page.
  for (const [locale, sources, branchHead] of [
    ["en", "Sources", "branch head"],
    ["ar", "المصادر", "أحدث commit في الفرع"],
  ] as const) {
    test(`names the branches it read, in ${locale}`, async ({ page }) => {
      const CHAT = "0193a000-0000-7000-8000-0000000000d1";
      // Starts with a digit: without isolation, right-to-left text moves it.
      const branches = ["2.4-hotfix", "release/a"] as const;
      const ranges = [":1-9", ":1-4"] as const;
      const at = new Date(Date.now() - 60_000).toISOString();
      const message = {
        status: "done",
        errorCode: null,
        parts: null,
        attachmentIds: [],
        files: [],
        createdAt: at,
      };
      await page.route("**/api/assistant/get-conversation**", (route) =>
        route.fulfill({
          json: {
            id: CHAT,
            title: "Compare two branches",
            temporary: false,
            pinnedAt: null,
            drafts: [],
            messages: [
              {
                ...message,
                id: "0193a000-0000-7000-8000-000000000201",
                role: "user",
                content: "What differs between the two branches?",
                sources: null,
                context: {
                  kind: "project",
                  label: "ACME App",
                  deleted: false,
                  projectId: "0193a000-0000-7000-8000-000000000001",
                  environmentId: null,
                },
                toolCalls: [],
              },
              {
                ...message,
                id: "0193a000-0000-7000-8000-000000000202",
                role: "assistant",
                content: "The hotfix changes the port.",
                context: null,
                sources: branches.map((name, i) => ({
                  componentKey: "backend",
                  repoFullName: "acme/backend",
                  ciConnectionId: null,
                  commitSha: `${i + 1}`.repeat(40),
                  ref: name,
                  deployed: false,
                  deployedAt: null,
                  version: { kind: "branch", name },
                  opened: true,
                })),
                toolCalls: branches.map((version, i) => ({
                  tool: "read_file",
                  meta: {
                    version,
                    paths: ["backend/src/app.ts"],
                    ranges: [`backend/src/app.ts${ranges[i]}`],
                  },
                })),
              },
            ],
          },
        })
      );
      await page.goto(`/${locale}/assistant?c=${CHAT}`);
      const shown = await openSources(page, sources);
      for (const [i, name] of branches.entries()) {
        const sha = `${i + 1}`.repeat(7);
        const range = ranges[i] ?? "";
        const code = shown
          .getByRole("listitem")
          .filter({ hasText: `@ ${sha}` });
        await expect(code).toHaveText(
          `acme/backend @ ${sha}${name} · ${branchHead}`
        );
        const file = shown
          .getByRole("listitem")
          .filter({ hasText: `${name}: ` });
        await expect(file).toHaveText(`${name}: backend/src/app.ts${range}`);
        // In two pieces, so a moved half of the branch's name shows.
        const [head, tail] = [name.slice(0, 3), name.slice(3)];
        await expectLeftToRight(file, [head, `${tail}:`, "backend/", range]);
        await expectLeftToRight(
          code,
          locale === "en" ? [name, branchHead] : [branchHead, name]
        );
        await expectLeftToRight(code, [head, tail]);
      }
    });
  }
});

test.describe("a workbook made by an answer", () => {
  // Files need object storage: run with E2E_S3_* naming one (a local Garage).
  test.skip(
    !process.env.E2E_S3_ENDPOINT,
    "needs object storage (E2E_S3_ENDPOINT, E2E_S3_BUCKET, E2E_S3_ACCESS_KEY, E2E_S3_SECRET_KEY)"
  );

  const XLSX =
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
  const ROWS = [
    ["Case", "Title", "Status"],
    ["TC-1", "Sign in", "Passed"],
    ["TC-2", "Export a report", "Failed"],
    ["TC-3", "Not copied", "Passed"],
  ];

  async function workbookOf(rows: string[][]): Promise<Buffer> {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("Cases").addRows(rows);
    return Buffer.from(await workbook.xlsx.writeBuffer());
  }

  /** Uploads a workbook in the open composer and asks to merge it. */
  async function merge(
    page: Page,
    { question, filename }: { question: string; filename: string }
  ): Promise<Buffer> {
    const bytes = await workbookOf(ROWS);
    await page
      .getByTestId("composer-file-input")
      .setInputFiles({ name: filename, mimeType: XLSX, buffer: bytes });
    const group = page
      .locator("[data-slot=input-group]")
      .filter({ has: page.locator("textarea") });
    await group.locator("textarea").fill(question);
    // Send waits for the upload.
    const send = group.getByRole("button", { name: /^(Send|إرسال)$/ });
    await expect(send).toBeEnabled();
    await send.click();
    await expect(page.getByText(MERGE_ANSWER)).toBeVisible({ timeout: 30_000 });
    return bytes;
  }

  /** Clicks a file's link; its name and bytes as the browser saved them. */
  async function download(page: Page, link: Locator) {
    const started = page.waitForEvent("download");
    await link.click();
    const file = await started;
    return {
      filename: file.suggestedFilename(),
      bytes: await readFile(await file.path()),
    };
  }

  test("shows under the answer without a reload, and downloads", async ({
    page,
  }) => {
    await page.goto("/en/assistant");
    const uploaded = await merge(page, {
      question: "merge into excel",
      filename: "cases.xlsx",
    });
    const card = page.locator("[data-made-file]");
    await expect(card).toHaveCount(1);
    await expect(card).toHaveText(new RegExp(`^${MERGED_FILENAME}[\\d.]+ KB$`));

    const made = await download(
      page,
      page.getByRole("link", { name: `Download ${MERGED_FILENAME}` })
    );
    expect(made.filename).toBe(MERGED_FILENAME);
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(made.bytes as never);
    const sheet = workbook.getWorksheet("Cases");
    const rows = sheet?.getRows(1, sheet.rowCount) ?? [];
    expect(rows.map((row) => (row.values as string[]).slice(1))).toEqual([
      ...ROWS.slice(0, 3),
      MERGED_ROW,
    ]);
    const yellow = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFFFFF00" },
    };
    expect(rows.at(-1)?.getCell(1).fill).toMatchObject(yellow);
    expect(rows.at(-2)?.getCell(1).fill).not.toMatchObject(yellow);

    // The question's own file is a link too, to the bytes that were sent.
    const sent = await download(
      page,
      page.getByRole("link", { name: "Download cases.xlsx", exact: true })
    );
    expect(sent.filename).toBe("cases.xlsx");
    expect(sent.bytes.equals(uploaded)).toBe(true);

    await page.reload();
    await expect(card).toHaveCount(1);
  });

  test("fits a phone in Arabic, with a long name cut and shown in full on focus", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/ar/assistant");
    await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
    const long = `${"merged-test-cases-".repeat(5)}final.xlsx`;
    // Starts with a digit: without isolation, right-to-left text moves it.
    const short = "2026-12 cases v2.xlsx";
    await merge(page, {
      question: `merge into excel as ${long}`,
      filename: short,
    });

    const link = page.getByRole("link", { name: `تنزيل ${long}` });
    await expect(link).toBeVisible();
    // Inside the thread, which does not scroll sideways.
    const fit = await link.evaluate((el) => {
      const thread = el.closest(".overflow-y-auto");
      if (!thread) throw new Error("no thread");
      const [own, box] = [el, thread].map((e) => e.getBoundingClientRect());
      return {
        start: (box?.right ?? 0) - (own?.right ?? 0),
        end: (own?.left ?? 0) - (box?.left ?? 0),
        sideways: thread.scrollWidth - thread.clientWidth,
        page: document.documentElement.scrollWidth - window.innerWidth,
      };
    });
    expect(fit.start).toBeGreaterThanOrEqual(0);
    expect(fit.end).toBeGreaterThanOrEqual(0);
    expect(fit.sideways).toBe(0);
    expect(fit.page).toBeLessThanOrEqual(0);

    // The name is cut; the icon, size and download sign beside it are not,
    // and follow each other from right to left.
    const [name, size] = [
      link.locator("bdi").first(),
      link.locator("bdi").last(),
    ];
    expect(
      await name.evaluate((el) => el.scrollWidth - el.clientWidth)
    ).toBeGreaterThan(0);
    expect(await size.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(
      0
    );
    await expectLeftToRight(size, [
      /^[\d.]+/.exec(await size.innerText())?.[0] ?? "",
      "KB",
    ]);
    const lefts = await link.evaluate((el) =>
      [...el.children].map((child) => child.getBoundingClientRect().left)
    );
    expect(lefts).toHaveLength(4);
    expect(lefts).toEqual([...lefts].sort((a, b) => b - a));

    const sent = page.locator("[data-sent-file] bdi").first();
    await expectLeftToRight(sent, ["2026-12", "cases", "v2.xlsx"]);

    // Reached with the keyboard: the tooltip ignores a focus set by a script.
    await link.focus();
    await page.keyboard.press("Tab");
    await page.keyboard.press("Shift+Tab");
    await expect(link).toBeFocused();
    // Another control's tooltip may still be closing.
    const tooltip = page
      .locator("[data-slot=tooltip-content]")
      .filter({ hasText: long });
    await expect(tooltip).toBeVisible();
    const shown = await tooltip.boundingBox();
    expect(shown?.x).toBeGreaterThanOrEqual(0);
    expect((shown?.x ?? 0) + (shown?.width ?? 0)).toBeLessThanOrEqual(390);
  });
});
