import { expect, type Locator, type Page, test } from "@playwright/test";
import postgres from "postgres";
import { type AssistantStub, startAssistantStub } from "./assistant-stub";
import {
  AUTH_FILE,
  expectSideBySide,
  seedDatabaseEnvironment,
  signInPastRateLimit,
  submitCode,
  totpCode,
} from "./support";

// The Assistant beside a page: docked from a 1280px window, a modal sheet
// below. The model is the local stub (e2e/assistant-stub.ts), never a real
// provider, and it notes every question it is asked.

const DESKTOP = { width: 1536, height: 743 };
test.use({
  storageState: AUTH_FILE,
  viewport: DESKTOP,
  deviceScaleFactor: 1.25,
});

const ANSWER = "lives in the auth module.";
const FAILED_TAG = "1.4.0";
let stub: AssistantStub;
let sql: ReturnType<typeof postgres> | undefined;
let env: Awaited<ReturnType<typeof seedDatabaseEnvironment>>;
let projectName = "";
let failedRunId = "";
let documentSlug = "";
/** The seeded issue's, as people and the model read it. */
let issueKey = "";

test.beforeAll(async ({ browser, baseURL }) => {
  stub = await startAssistantStub();
  const db = postgres(process.env.DATABASE_URL ?? "", {
    max: 1,
    onnotice: () => {},
  });
  sql = db;
  const context = await browser.newContext({
    baseURL,
    storageState: AUTH_FILE,
  });
  try {
    const page = await context.newPage();
    env = await seedDatabaseEnvironment(page);
    const projects = (await (
      await page.request.get("/api/project-catalog/list-projects")
    ).json()) as { id: string; key: string; name: string }[];
    const project = projects.find((p) => p.key === env.key);
    projectName = project?.name ?? "";
    const issue = await page.request.post("/api/issues/create-issue", {
      data: {
        data: { projectId: project?.id, title: "Export stops halfway" },
      },
    });
    expect(issue.ok()).toBe(true);
    issueKey = `${env.key}-1`;
    const variable = await page.request.put(
      `/api/environments/${env.id}/variables/A_RATHER_LONG_VARIABLE_NAME`,
      {
        data: {
          kind: "plain",
          value: `https://example.com/${"x".repeat(110)}`,
        },
      }
    );
    expect(variable.ok()).toBe(true);
  } finally {
    await context.close();
  }

  // A deploy that failed after one that worked, as the worker leaves them.
  const component = `backend-${env.key.toLowerCase()}`;
  const [connection] = await db<{ id: string }[]>`
    insert into ci_connections (name, provider, forge, base_url)
    values (${`E2E CI ${env.key}`}, 'woodpecker', 'bitbucket', 'https://ci.example.com')
    returning id`;
  await db`
    insert into app_components
      (component_key, ci_connection_id, repo_full_name, bundle_image, notify_secret)
    values
      (${component}, ${connection?.id ?? ""}, ${`acme/${component}`}, 'backend-deploy', 'e2e-not-a-secret')`;
  const [target] = await db<{ id: string }[]>`
    insert into deploy_targets
      (environment_id, component_key, server_id, source_branch, kind, deploy_dir, services)
    select ${env.id}, ${component}, s.id, 'main', 'compose', '/srv/backend', ${["web"]}
    from servers s order by s.created_at desc limit 1
    returning id`;
  const deploy = async (tag: string, status: string, minutesAgo: number) => {
    const at = new Date(Date.now() - minutesAgo * 60_000);
    const [run] = await db<{ id: string }[]>`
      insert into runs (environment_id, description, status, kind, output, run_at, completed_at)
      values (${env.id}, ${`Deploy ${tag}`}, ${status}, 'deploy', 'done', ${at}, ${at})
      returning id`;
    await db`
      insert into deployments
        (target_id, environment_id, run_id, tag, trigger, status, created_at, finished_at)
      values
        (${target?.id ?? ""}, ${env.id}, ${run?.id ?? ""}, ${tag}, 'manual', ${status}, ${at}, ${at})`;
    return run?.id ?? "";
  };
  await deploy("1.3.0", "success", 90);
  failedRunId = await deploy(FAILED_TAG, "failed", 30);

  const [collection] = await db<{ id: string }[]>`
    insert into knowledge_collections (name, rank)
    values (${`Runbooks ${env.key}`}, 'a9') returning id`;
  documentSlug = `release-guide-${env.key.toLowerCase()}`;
  await db`
    insert into knowledge_documents
      (collection_id, title, slug, content, content_text, rank, published_at)
    values
      (${collection?.id ?? ""}, 'Release guide', ${documentSlug}, 'Body', 'Body', 'a1', now())`;
});

test.afterAll(async () => {
  await stub.close();
  await sql?.end();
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

const toggle = (page: Page) =>
  page.locator("[data-app-header]").getByRole("button", { name: "Assistant" });
const docked = (page: Page) =>
  page.getByRole("complementary", { name: "Assistant" });
const sheet = (page: Page) => page.getByRole("dialog", { name: "Assistant" });
const boxIn = (panel: Locator) =>
  panel.getByPlaceholder("Ask anything — type @ to pick a project");
const chipIn = (panel: Locator) => panel.locator("[data-subject-chip]");
/** The messages: the chat's title in the header repeats its first question. */
const threadIn = (panel: Locator) => panel.getByRole("log");
const issuePath = () => `/en/${env.key}/issues/1`;
const environmentPath = () => `/en/${env.key}/${env.slug}`;

async function openByShortcut(page: Page) {
  // The shortcut is there once the header is: the app has rendered.
  await expect(toggle(page)).toBeVisible();
  await page.keyboard.press("Control+j");
}

/** Sends `question` and waits for its answer; what the model was asked. */
async function ask(panel: Locator, question: string, answer = ANSWER) {
  const before = stub.questions.length;
  await boxIn(panel).fill(question);
  await panel.getByRole("button", { name: "Send" }).click();
  await expect(threadIn(panel).getByText(answer)).toBeVisible({
    timeout: 30_000,
  });
  // Ended.
  await expect(
    panel.getByRole("button", { name: "Copy answer" }).last()
  ).toBeVisible();
  // One, so nothing had been asked before it either.
  const asked = stub.questions.slice(before);
  expect(asked).toHaveLength(1);
  expect(asked[0]).toContain(question);
  return asked[0] ?? "";
}

test("the button and the shortcut open it, and closing gives the focus back", async ({
  page,
}) => {
  await page.goto(issuePath());
  const button = toggle(page);
  await expect(button).toHaveAttribute("aria-expanded", "false");
  await button.click();
  await expect(button).toHaveAttribute("aria-expanded", "true");
  const box = boxIn(docked(page));
  await expect(box).toBeFocused();
  await docked(page)
    .getByRole("button", { name: "Close the assistant" })
    .click();
  await expect(docked(page)).toHaveCount(0);
  await expect(button).toBeFocused();

  // From a control of the page: open, back to the page, box again, close.
  const ofPage = page.getByRole("button", { name: "Ask about this" });
  await ofPage.focus();
  await page.keyboard.press("Control+j");
  await expect(box).toBeFocused();
  await ofPage.focus();
  await page.keyboard.press("Control+j");
  await expect(box).toBeFocused();
  await page.keyboard.press("Control+j");
  await expect(docked(page)).toHaveCount(0);
  await expect(ofPage).toBeFocused();
});

test("a question knows the issue on screen, and the chat stays through navigation and reload", async ({
  page,
}) => {
  await page.goto(issuePath());
  await openByShortcut(page);
  const panel = docked(page);
  await expect(chipIn(panel)).toHaveText(issueKey);
  const asked = await ask(panel, "Why did this fail?");
  expect(asked).toContain(`On screen: issue \`${issueKey}\`.`);

  await page
    .getByRole("link", { name: "Projects", exact: true })
    .first()
    .click();
  await expect(page).toHaveURL(/\/en\/projects$/);
  await expect(threadIn(panel).getByText(ANSWER)).toBeVisible();
  await expect(chipIn(panel)).toHaveCount(0);

  await page.reload();
  await expect(threadIn(panel).getByText("Why did this fail?")).toBeVisible();
  await expect(threadIn(panel).getByText(ANSWER)).toBeVisible();
});

test("a label removed before sending is not sent", async ({ page }) => {
  await page.goto(issuePath());
  await openByShortcut(page);
  const panel = docked(page);
  await panel.getByRole("button", { name: `Remove label ${issueKey}` }).click();
  await expect(chipIn(panel)).toHaveCount(0);
  const asked = await ask(panel, "What can you do?");
  expect(asked).not.toContain("On screen");
  expect(asked).not.toContain(issueKey);
  await expect(panel.locator("[data-question-subject]")).toHaveCount(0);
});

test.describe("Ask about this", () => {
  const places: [name: string, open: (page: Page) => Promise<void>][] = [
    [
      "a failed run's page",
      async (page) => {
        await page.goto(`${environmentPath()}/history/${failedRunId}`);
        await page.getByRole("button", { name: "Ask about this" }).click();
      },
    ],
    [
      "a failed deploy's row",
      async (page) => {
        await page.goto(`${environmentPath()}/deploys`);
        const actions = (tag: string) =>
          page.getByRole("button", { name: `Actions for ${tag}` });
        const item = page.getByRole("menuitem", { name: "Ask about this" });
        // Offered for a failed one only.
        await actions("1.3.0").click();
        await expect(
          page.getByRole("menuitem", { name: "View log" })
        ).toBeVisible();
        await expect(item).toHaveCount(0);
        await page.keyboard.press("Escape");
        await expect(page.getByRole("menu")).toHaveCount(0);
        await actions(FAILED_TAG).click();
        await item.click();
      },
    ],
  ];
  for (const [name, open] of places) {
    test(`on ${name} sends nothing until Send`, async ({ page }) => {
      const sent: string[] = [];
      page.on("request", (request) => {
        const { pathname } = new URL(request.url());
        if (
          request.method() !== "GET" &&
          pathname.startsWith("/api/assistant/")
        ) {
          sent.push(pathname);
        }
      });
      const before = stub.questions.length;
      await open(page);
      const panel = docked(page);
      await expect(chipIn(panel)).toHaveText(`Deploy ${FAILED_TAG}`);
      await expect(boxIn(panel)).toBeFocused();
      await expect(boxIn(panel)).toHaveValue("");
      expect(sent).toEqual([]);
      expect(stub.questions).toHaveLength(before);

      const asked = await ask(panel, "Why did this fail?");
      expect(asked).toContain("On screen: a `deploy` run.");
      expect(asked).toContain(`get_run (runId \`${failedRunId}\`)`);
      expect(stub.questions).toHaveLength(before + 1);
    });
  }
});

test("below 1280px it is a sheet: a link in an answer closes it and shows its page", async ({
  page,
}) => {
  await page.setViewportSize({ width: 1100, height: 743 });
  await page.goto(issuePath());
  await openByShortcut(page);
  const panel = sheet(page);
  await expect(boxIn(panel)).toBeFocused();
  await expect(docked(page)).toHaveCount(0);
  const question = `bad links for ${env.key}`;
  await ask(panel, question, "changed");

  // A reload does not bring it back over the page; the chat is kept.
  await page.reload();
  await expect(toggle(page)).toHaveAttribute("aria-expanded", "false");
  await expect(panel).toHaveCount(0);
  await toggle(page).click();
  await expect(threadIn(panel).getByText(question)).toBeVisible();

  await panel.getByRole("link", { name: env.key, exact: true }).click();
  await expect(page).toHaveURL(new RegExp(`/en/${env.key}$`));
  await expect(panel).toHaveCount(0);
  await expect(
    page.getByRole("heading", { level: 1, name: projectName })
  ).toBeVisible();
  await toggle(page).click();
  await expect(threadIn(panel).getByText(question)).toBeVisible();
});

test("crossing 1280px with it open keeps the chat and the text being typed", async ({
  page,
}) => {
  await page.goto(issuePath());
  await openByShortcut(page);
  await ask(docked(page), "Why did this fail?");
  await boxIn(docked(page)).fill("Half a question");

  await page.setViewportSize({ width: 1100, height: 743 });
  await expect(docked(page)).toHaveCount(0);
  await expect(threadIn(sheet(page)).getByText(ANSWER)).toBeVisible();
  await expect(boxIn(sheet(page))).toHaveValue("Half a question");

  await page.setViewportSize(DESKTOP);
  await expect(sheet(page)).toHaveCount(0);
  await expect(threadIn(docked(page)).getByText(ANSWER)).toBeVisible();
  await expect(boxIn(docked(page))).toHaveValue("Half a question");
  await expect(chipIn(docked(page))).toHaveText(issueKey);
});

test("signing out forgets it", async ({ browser, baseURL }) => {
  // Two sign-ins, and each may wait for the rate limit to reset.
  test.setTimeout(180_000);
  // A session of its own: signing out ends the one the other specs share.
  const context = await browser.newContext({
    baseURL,
    storageState: { cookies: [], origins: [] },
    viewport: DESKTOP,
  });
  const page = await context.newPage();
  try {
    await page.goto(`/en/sign-in?redirect=/${env.key}/issues/1`);
    await signInPastRateLimit(page);
    await submitCode(page, await totpCode());
    await expect(page).toHaveURL(new RegExp(`${issuePath()}$`));
    await openByShortcut(page);
    await ask(docked(page), "Why did this fail?");

    await page.getByRole("button", { name: "User menu" }).first().click();
    await page.getByRole("menuitem", { name: "Sign out" }).click();
    await expect(page).toHaveURL(/\/en\/sign-in/);
    await signInPastRateLimit(page);
    await submitCode(page, await totpCode());
    await expect(toggle(page)).toHaveAttribute("aria-expanded", "false");
    await expect(docked(page)).toHaveCount(0);
    // Neither open nor holding the chat it had.
    await toggle(page).click();
    await expect(boxIn(docked(page))).toBeFocused();
    await expect(
      docked(page).getByRole("heading", { name: "New chat" })
    ).toBeVisible();
    await expect(threadIn(docked(page)).getByText(ANSWER)).toHaveCount(0);
  } finally {
    await context.close();
  }
});

test("in Arabic it docks on the left", async ({ page }) => {
  await page.goto(`/ar/${env.key}/issues/1`);
  await expect(page.locator("html")).toHaveAttribute("dir", "rtl");
  await expect(page.locator("#main-content h1")).toBeVisible();
  await page.keyboard.press("Control+j");
  const panel = page.locator("aside#assistant-panel");
  await expect(panel.locator("textarea")).toBeFocused();
  const [side, main] = await Promise.all([
    panel.boundingBox(),
    page.locator("#main-content").boundingBox(),
  ]);
  expect(side?.x).toBe(0);
  expect(main?.x).toBeGreaterThanOrEqual((side?.x ?? 0) + (side?.width ?? 0));
  await expectSideBySide(page);
});

// A sample, not every page: those a question usually starts from, and the
// widest ones the seed above can open. Storage shows its empty state only: no
// object storage is connected here.
const PAGES = (): string[] => [
  "/en",
  "/en/projects",
  `/en/${env.key}`,
  `/en/${env.key}/issues`,
  issuePath(),
  `/en/${env.key}/releases`,
  `/en/${env.key}/settings`,
  `/en/${env.key}/settings?tab=members`,
  `/en/${env.key}/environments/new`,
  environmentPath(),
  `${environmentPath()}/deploys`,
  `${environmentPath()}/history`,
  `${environmentPath()}/history/${failedRunId}`,
  `${environmentPath()}/databases`,
  `${environmentPath()}/storage`,
  `${environmentPath()}/services/backend/logs`,
  `${environmentPath()}/settings`,
  `${environmentPath()}/settings?tab=variables`,
  "/en/knowledge",
  `/en/knowledge/${documentSlug}`,
  "/en/servers",
  "/en/people",
  "/en/account",
  "/en/admin/users",
  "/en/admin/users?tab=access",
  "/en/admin/activity",
];
for (const width of [1280, 1536]) {
  test(`at ${width}px no page beside it overflows sideways or overlaps its controls`, async ({
    page,
  }) => {
    test.setTimeout(120_000);
    // No server is reached: the log is empty.
    await page.route("**/logs/stream**", (route) =>
      route.fulfill({
        contentType: "text/event-stream",
        body: "event: ready\ndata: {}\n\nevent: close\ndata: {}\n\n",
      })
    );
    // Nor is a database host.
    await page.route("**/api/backups/get-backup-list**", (route) =>
      route.fulfill({
        json: {
          success: true,
          data: [
            {
              name: "app_20261201_080000_before_migration_v42.sql.gz",
              size: 498_765_432,
              modifiedAt: "2026-12-01T08:00:00.000Z",
              note: "before the V42 migration rollout",
              createdBy: null,
              recorded: false,
              database: "app",
            },
          ],
        },
      })
    );
    await page.route("**/api/databases/get-database-list**", (route) =>
      route.fulfill({
        json: {
          success: true,
          data: ["app", "app_copy"].map((name) => ({
            name,
            isDefault: name === "app",
            sizeBytes: 1024,
            hasPreviousCopy: false,
            hasUnrecordedPreviousCopy: false,
          })),
          orphanedCopies: [],
        },
      })
    );
    await page.setViewportSize({ width, height: 743 });
    await page.goto("/en");
    await openByShortcut(page);
    await expect(boxIn(docked(page))).toBeFocused();
    for (const path of PAGES()) {
      await test.step(path, async () => {
        await page.goto(path);
        await expect(boxIn(docked(page))).toBeVisible();
        await expect(page.locator("#main-content h1").first()).toBeVisible();
        await expect(
          page.locator("#main-content [data-slot=skeleton]")
        ).toHaveCount(0);
        await expectSideBySide(page);
      });
    }
  });
}
