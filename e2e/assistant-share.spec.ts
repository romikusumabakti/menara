import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { DeleteObjectCommand, S3Client } from "@aws-sdk/client-s3";
import {
  type Browser,
  expect,
  type Locator,
  type Page,
  test,
} from "@playwright/test";
import ExcelJS from "exceljs";
import postgres from "postgres";
import {
  type AssistantStub,
  MERGE_ANSWER,
  MERGED_FILENAME,
  startAssistantStub,
} from "./assistant-stub";
import { ADMIN, AUTH_FILE, expectSideBySide, signUpUser } from "./support";

// A chat shared with a person: the admin owns it, Rita may read it (she is in
// its project, and in another), Olga may not (she is only in the other). The
// model is the local stub (e2e/assistant-stub.ts), never a real provider, and
// it notes everything it is asked: sharing and reading ask it nothing.

test.use({ storageState: AUTH_FILE });

const ANSWER = "lives in the auth module.";
// Names of this run: the database may hold those of an earlier one.
const RUN = randomUUID().slice(0, 6).toUpperCase();
const PROJECT = { key: `S${RUN}`, name: `ACME ${RUN}` };
const OTHER_PROJECT = { key: `T${RUN}`, name: `BETA ${RUN}` };

type Person = Awaited<ReturnType<typeof signUpUser>>;
let stub: AssistantStub;
let rita: Person;
let olga: Person;
let projectId = "";

test.beforeAll(async ({ browser, baseURL }) => {
  // Two sign-ins, and each may wait for the rate limit to reset.
  test.setTimeout(180_000);
  stub = await startAssistantStub();
  rita = await signUpUser(browser, baseURL, {
    name: `Rita ${RUN}`,
    role: "qa",
  });
  olga = await signUpUser(browser, baseURL, {
    name: `Olga ${RUN}`,
    role: "qa",
  });
  const context = await browser.newContext({
    baseURL,
    storageState: AUTH_FILE,
  });
  try {
    const add = async (project: typeof PROJECT, people: Person[]) => {
      const created = await context.request.post(
        "/api/project-catalog/add-project",
        { data: { data: project } }
      );
      expect(created.ok()).toBe(true);
      const { id } = ((await created.json()) as { data: { id: string } }).data;
      for (const person of people) {
        await setMember(context.request, id, person, true);
      }
      return id;
    };
    projectId = await add(PROJECT, [rita]);
    await add(OTHER_PROJECT, [rita, olga]);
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

async function setMember(
  request: Page["request"],
  project: string,
  person: Person,
  member: boolean
) {
  const path = member ? "add-project-member" : "remove-project-member";
  const answer = await request.post(`/api/project-members/${path}`, {
    data: { input: { projectId: project, userId: person.id } },
  });
  expect(((await answer.json()) as { success: boolean }).success).toBe(true);
}

/** Runs `use` with a page of that person's own session. */
async function as(
  browser: Browser,
  baseURL: string | undefined,
  person: Person,
  use: (page: Page) => Promise<void>
) {
  const context = await browser.newContext({
    baseURL,
    storageState: person.storageState,
  });
  try {
    await use(await context.newPage());
  } finally {
    await context.close();
  }
}

/** Everything the model was asked so far. */
const asked = () => stub.questions.length + stub.titles.length;
/** A chat's name: its first question, short enough to be its title too. */
const named = (what: string) => `${what} ${randomUUID().slice(0, 8)}`;

const thread = (scope: Page | Locator) => scope.getByRole("log");
const chats = (page: Page) => page.getByRole("navigation", { name: "Chats" });
const rowOf = (page: Page, title: string) =>
  chats(page).getByRole("listitem").filter({ hasText: title });
const dialog = (page: Page) => page.getByRole("dialog", { name: "Share chat" });
const notFound = (page: Page) =>
  page.getByRole("heading", { name: "Page not found" });

/**
 * Sends a question and waits until its answer has ended, and until a new
 * chat's title was asked for: later requests are then somebody else's.
 */
async function ask(scope: Page | Locator, question: string, answer = ANSWER) {
  const answers = thread(scope).getByText(answer);
  const before = await answers.count();
  const box = scope.locator("[data-slot=input-group]:has(textarea)");
  await box.locator("textarea").fill(question);
  await box.getByRole("button", { name: "Send" }).click();
  await expect(answers).toHaveCount(before + 1, { timeout: 30_000 });
  await expect(scope.getByRole("button", { name: "Copy answer" })).toHaveCount(
    before + 1
  );
  if (before === 0) {
    await expect.poll(() => stub.titles).toContain(question);
  }
}

/** A new chat about the project, open on the Assistant's page. */
async function newChat(page: Page, question: string) {
  // Leads to the Assistant's page with the project picked.
  await page.goto(`/en/${PROJECT.key}/assistant`);
  await ask(page, question);
  await expect(rowOf(page, question)).toBeVisible();
}

async function openFromList(page: Page, title: string) {
  const row = rowOf(page, title);
  await row.hover();
  await row.getByRole("button", { name: "Chat actions" }).click();
  await page.getByRole("menuitem", { name: "Share", exact: true }).click();
  await expect(dialog(page).getByText(title, { exact: true })).toBeVisible();
}

const openPeople = (page: Page) =>
  dialog(page).getByRole("combobox", { name: "Add people" }).click();

/** Adds Rita from the open list of people; the address of the copy. */
async function pickRita(page: Page): Promise<string> {
  const shared = page.waitForResponse("**/api/assistant/share-conversation");
  await page.getByRole("option", { name: rita.name }).click();
  const response = await shared;
  expect(response.ok()).toBe(true);
  const { shareId } = (await response.json()) as { shareId: string };
  await expect(
    dialog(page).getByRole("button", { name: `Remove ${rita.name}` })
  ).toBeVisible();
  return `/assistant/shared/${shareId}`;
}

async function shareWithRita(page: Page): Promise<string> {
  await openPeople(page);
  return pickRita(page);
}

async function stopSharing(page: Page) {
  await dialog(page).getByRole("button", { name: "Stop sharing" }).click();
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Stop sharing" })
    .click();
  await expect(page.getByText("No longer shared.")).toBeVisible();
}

test("shared from the list, read from its notification, updated, and taken back", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(90_000);
  const question = named("Where is login");
  const later = named("And where is logout");
  await newChat(page, question);
  const before = asked();

  await as(browser, baseURL, rita, async (reader) => {
    // Already looking at another page when the chat is shared.
    const stream = reader.waitForResponse((r) =>
      r.url().includes("/api/notifications/stream")
    );
    await reader.goto("/en");
    await stream;

    await openFromList(page, question);
    const path = await shareWithRita(page);
    await page.keyboard.press("Escape");
    await expect(rowOf(page, question).getByText("Shared")).toBeAttached();

    await reader.getByRole("button", { name: "Notifications" }).click();
    await reader
      .getByRole("link", { name: `${ADMIN.name} shared a chat with you` })
      .filter({ hasText: question })
      .click();
    await expect(reader).toHaveURL(new RegExp(`/en${path}$`));
    await expect(
      reader.getByRole("heading", { name: question, level: 1 })
    ).toBeVisible();
    await expect(
      reader.getByText(`Shared by ${ADMIN.name}`, { exact: false })
    ).toBeVisible();
    await expect(thread(reader).getByText(question)).toBeVisible();
    await expect(thread(reader).getByText(ANSWER)).toBeVisible();
    // Only read: nothing to ask with, and nothing that would ask again.
    await expect(reader.locator("#main-content textarea")).toHaveCount(0);
    for (const name of ["Retry", "Edit question"]) {
      await expect(reader.getByRole("button", { name })).toHaveCount(0);
    }
    const listed = chats(reader).getByRole("link", { name: question });
    await expect(
      chats(reader).getByRole("heading", { name: "Shared with me" })
    ).toBeVisible();
    await expect(listed).toHaveAttribute("aria-current", "page");

    // Asked on: the copy stays as it was.
    expect(asked()).toBe(before);
    await ask(page, later);
    await reader.reload();
    await expect(thread(reader).getByText(ANSWER)).toHaveCount(1);
    await expect(thread(reader).getByText(later)).toHaveCount(0);

    await openFromList(page, question);
    await expect(
      dialog(page).getByText("The chat has changed since this copy was made.")
    ).toBeVisible();
    await dialog(page).getByRole("button", { name: "Update copy" }).click();
    await expect(page.getByText("Copy updated.")).toBeVisible();
    await expect(
      dialog(page).getByRole("button", { name: "Update copy" })
    ).toHaveCount(0);
    await reader.reload();
    await expect(thread(reader).getByText(later)).toBeVisible();
    await expect(thread(reader).getByText(ANSWER)).toHaveCount(2);

    // Taken back while it is open there.
    await stopSharing(page);
    await expect(
      dialog(page).getByRole("button", { name: "Copy link" })
    ).toHaveCount(0);
    await reader.reload();
    await expect(notFound(reader)).toBeVisible();
    await expect(reader.getByText(question)).toHaveCount(0);
    const list = reader.waitForResponse("**/api/assistant/list-shared");
    await reader.goto("/en/assistant");
    expect(await (await list).json()).toEqual({ items: [] });
    await expect(chats(reader)).toBeVisible();
    await expect(
      chats(reader).getByRole("heading", { name: "Shared with me" })
    ).toHaveCount(0);
  });

  // The owner's second question, and nothing else.
  expect(asked()).toBe(before + 1);
  expect(stub.questions.at(-1)).toContain(later);
});

test("only someone who sees the chat's project can be picked or open it", async ({
  page,
  browser,
  baseURL,
}) => {
  const question = named("Who may read this");
  await newChat(page, question);
  const before = asked();

  await openFromList(page, question);
  await openPeople(page);
  const blocked = page.getByRole("option", { name: olga.name, exact: true });
  await expect(blocked).toHaveAccessibleDescription(
    `No access to ${PROJECT.name}`
  );
  await expect(blocked).toBeDisabled();
  const path = await pickRita(page);

  await as(browser, baseURL, olga, async (other) => {
    // The same as for a copy that does not exist.
    for (const link of [path, `/assistant/shared/${randomUUID()}`]) {
      const read = other.waitForResponse("**/api/assistant/get-shared?**");
      await other.goto(`/en${link}`);
      expect((await read).status()).toBe(404);
      await expect(notFound(other)).toBeVisible();
      await expect(other.getByText(question)).toHaveCount(0);
    }
  });

  await as(browser, baseURL, rita, async (reader) => {
    await reader.goto(`/en${path}`);
    await expect(thread(reader).getByText(ANSWER)).toBeVisible();
    // Off the project (still in another) it closes; back on it, it opens.
    await setMember(page.request, projectId, rita, false);
    try {
      await reader.reload();
      await expect(notFound(reader)).toBeVisible();
    } finally {
      await setMember(page.request, projectId, rita, true);
    }
    await reader.reload();
    await expect(thread(reader).getByText(ANSWER)).toBeVisible();
  });
  expect(asked()).toBe(before);
});

test("beside a page the Assistant shares the chat it shows, also after a change of chat", async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({ width: 1536, height: 743 });
  await page.goto(`/en/${PROJECT.key}`);
  await page
    .locator("[data-app-header]")
    .getByRole("button", { name: "Assistant" })
    .click();
  const side = page.getByRole("complementary", { name: "Assistant" });
  const first = named("First chat here");
  const second = named("Second chat here");
  await ask(side, first);
  await side.getByRole("button", { name: "New chat" }).click();
  await ask(side, second);
  const before = asked();

  const share = side.getByRole("button", { name: "Share", exact: true });
  await share.click();
  await expect(dialog(page).getByText(second, { exact: true })).toBeVisible();
  const path = await shareWithRita(page);
  await page.keyboard.press("Escape");
  await expect(dialog(page)).toHaveCount(0);

  await side.getByRole("button", { name: "Recent chats" }).click();
  await page.getByRole("menuitem", { name: first }).click();
  await expect(thread(side).getByText(first)).toBeVisible();
  await expect(dialog(page)).toHaveCount(0);
  await share.click();
  await expect(dialog(page).getByText(first, { exact: true })).toBeVisible();
  // Nobody has this one.
  await expect(
    dialog(page).getByRole("combobox", { name: "Add people" })
  ).toBeVisible();
  await expect(
    dialog(page).getByRole("button", { name: `Remove ${rita.name}` })
  ).toHaveCount(0);
  await expect(
    dialog(page).getByRole("button", { name: "Copy link" })
  ).toHaveCount(0);

  await as(browser, baseURL, rita, async (reader) => {
    await reader.goto(`/en${path}`);
    await expect(thread(reader).getByText(second)).toBeVisible();
    // Once the list has loaded.
    await expect(
      chats(reader).getByRole("link", { name: second })
    ).toBeVisible();
    await expect(chats(reader).getByRole("link", { name: first })).toHaveCount(
      0
    );
  });
  expect(asked()).toBe(before);
});

test("a chat that read the servers is offered to nobody, and says why", async ({
  page,
}) => {
  const question = named("Please list the servers");
  await newChat(page, question);
  const before = asked();
  await openFromList(page, question);
  await expect(
    dialog(page).getByText(
      "This chat used server access or needed a strong sign-in, so it can't be shared."
    )
  ).toBeVisible();
  await expect(
    dialog(page).getByRole("combobox", { name: "Add people" })
  ).toHaveCount(0);
  expect(asked()).toBe(before);
});

test("in Arabic the shared chat fits its page", async ({
  page,
  browser,
  baseURL,
}) => {
  const question = named("Give me long answer");
  await page.goto(`/en/${PROJECT.key}/assistant`);
  await ask(page, question, "Paragraph 60 of the long answer.");
  await openFromList(page, question);
  const before = asked();
  const path = await shareWithRita(page);

  await as(browser, baseURL, rita, async (reader) => {
    await reader.goto(`/ar${path}`);
    await expect(reader.locator("html")).toHaveAttribute("dir", "rtl");
    const log = reader.getByRole("log");
    for (const width of [1280, 390]) {
      await reader.setViewportSize({ width, height: 800 });
      await expect(log.getByText("Paragraph 1 of")).toBeInViewport();
      await expectSideBySide(reader);
      expect(await log.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(
        0
      );
    }
  });
  expect(asked()).toBe(before);
});

test.describe("files", () => {
  // Files need object storage: run with E2E_S3_* naming one (a local Garage).
  const {
    E2E_S3_ENDPOINT: endpoint,
    E2E_S3_BUCKET: bucket,
    E2E_S3_ACCESS_KEY: accessKeyId = "",
    E2E_S3_SECRET_KEY: secretAccessKey = "",
  } = process.env;
  test.skip(
    !endpoint,
    "needs object storage (E2E_S3_ENDPOINT, E2E_S3_BUCKET, E2E_S3_ACCESS_KEY, E2E_S3_SECRET_KEY)"
  );

  /** A new chat with an uploaded workbook and one its answer made. */
  async function chatWithFiles(page: Page, question: string): Promise<Buffer> {
    const workbook = new ExcelJS.Workbook();
    workbook.addWorksheet("Cases").addRows([
      ["Case", "Title", "Status"],
      ["TC-1", "Sign in", "Passed"],
      ["TC-2", "Export a report", "Failed"],
    ]);
    const bytes = Buffer.from(await workbook.xlsx.writeBuffer());
    await page.goto(`/en/${PROJECT.key}/assistant`);
    await page.getByTestId("composer-file-input").setInputFiles({
      name: "cases.xlsx",
      mimeType:
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      buffer: bytes,
    });
    await ask(page, question, MERGE_ANSWER);
    return bytes;
  }

  const link = (page: Page, filename: string) =>
    page.getByRole("link", { name: `Download ${filename}`, exact: true });

  async function download(page: Page, filename: string): Promise<Buffer> {
    const started = page.waitForEvent("download");
    await link(page, filename).click();
    const file = await started;
    expect(file.suggestedFilename()).toBe(filename);
    return readFile(await file.path());
  }

  test("go along with the chat, and stop with it", async ({
    page,
    browser,
    baseURL,
  }) => {
    test.setTimeout(60_000);
    const question = named("merge into excel");
    const uploaded = await chatWithFiles(page, question);
    const made = await download(page, MERGED_FILENAME);
    const before = asked();

    await openFromList(page, question);
    // Listed before anybody has them.
    const files = dialog(page).getByRole("list", {
      name: "Files that go along (2)",
    });
    await expect(files).toContainText("cases.xlsx");
    await expect(files).toContainText(MERGED_FILENAME);
    const path = await shareWithRita(page);

    await as(browser, baseURL, rita, async (reader) => {
      await reader.goto(`/en${path}`);
      expect((await download(reader, "cases.xlsx")).equals(uploaded)).toBe(
        true
      );
      expect((await download(reader, MERGED_FILENAME)).equals(made)).toBe(true);

      await stopSharing(page);
      // Still on screen there: the click gets no file. Chromium reports a
      // failed download and no response, Firefox only the response.
      const file = link(reader, "cases.xlsx");
      const href = (await file.getAttribute("href")) ?? "";
      const failure = Promise.race([
        reader.waitForEvent("download").then((d) => d.failure()),
        reader
          .context()
          .waitForEvent("response", (r) => r.url().endsWith(href))
          .then((r) => (r.ok() ? null : r.statusText())),
      ]);
      await file.click();
      expect(await failure).not.toBeNull();
      expect((await reader.request.get(href)).status()).toBe(404);
    });
    // The owner's own files are untouched.
    await page.keyboard.press("Escape");
    expect((await download(page, "cases.xlsx")).equals(uploaded)).toBe(true);
    expect(asked()).toBe(before);
  });

  test("one gone from storage is left out, and the rest is shared", async ({
    page,
    browser,
    baseURL,
  }) => {
    const question = named("merge into excel");
    await chatWithFiles(page, question);
    const sql = postgres(process.env.DATABASE_URL ?? "", { max: 1 });
    let upload: { key: string } | undefined;
    try {
      [upload] = await sql<{ key: string }[]>`
        select f.storage_key as key
        from assistant_files f
        join assistant_messages m on m.id = f.message_id
        where m.content = ${question} and f.filename = 'cases.xlsx'`;
    } finally {
      await sql.end();
    }
    expect(upload).toBeDefined();
    const storage = new S3Client({
      endpoint,
      region: "garage",
      forcePathStyle: true,
      credentials: { accessKeyId, secretAccessKey },
    });
    await storage.send(
      new DeleteObjectCommand({ Bucket: bucket, Key: upload?.key ?? "" })
    );

    const before = asked();
    await openFromList(page, question);
    const path = await shareWithRita(page);
    await expect(
      dialog(page).getByRole("list", { name: "Files that go along (1)" })
    ).toHaveText(new RegExp(`^${MERGED_FILENAME}`));

    await as(browser, baseURL, rita, async (reader) => {
      await reader.goto(`/en${path}`);
      await expect(link(reader, MERGED_FILENAME)).toBeVisible();
      await expect(link(reader, "cases.xlsx")).toHaveCount(0);
      expect(
        (await download(reader, MERGED_FILENAME)).byteLength
      ).toBeGreaterThan(0);
    });
    expect(asked()).toBe(before);
  });
});
