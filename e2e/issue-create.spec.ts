import { expect, type Locator, type Page, test } from "@playwright/test";
import postgres from "postgres";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// The New issue dialog (chips, Ctrl/⌘+Enter, Create more, the `/` menu) and
// the global list's title width, in a real browser.

const LABEL = "e2e-triage";
const LONG_TITLE =
  "Checkout total shows the pre-discount amount after a voucher is applied twice";

/** Labels come from Jira sync only, so the spec seeds one directly. */
async function seedLabel() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await sql`insert into labels (name, color) values (${LABEL}, '#2563eb')
      on conflict (name) do nothing`;
  } finally {
    await sql.end();
  }
}

async function createProject(page: Page, key: string) {
  const res = await page.request.post("/api/project-catalog/add-project", {
    data: { data: { name: `E2E ${key}`, key } },
  });
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { data: { id: string } }).data.id;
}

/** A property chip in the dialog's chip row, by the property's name. */
function chip(dialog: Locator, name: string) {
  return dialog
    .getByRole("group", { name: "Properties" })
    .locator("button", { hasText: name });
}

test("New issue: chips, Ctrl/⌘+Enter, Create more and the / menu", async ({
  page,
}) => {
  await seedLabel();
  const key = `C${Date.now().toString(36).slice(-6).toUpperCase()}`;
  const projectId = await createProject(page, key);

  await page.goto(`/en/${key}/issues`);
  await page.getByRole("button", { name: "New issue" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New issue" });
  const title = dialog.getByLabel("Title");
  await expect(title).toBeVisible();

  // Properties through the chips.
  await chip(dialog, "Status").click();
  await page.getByRole("option", { name: "In progress" }).click();
  await expect(chip(dialog, "Status")).toContainText("In progress");
  await chip(dialog, "Priority").click();
  await page.getByRole("option", { name: "High" }).click();
  await expect(chip(dialog, "Priority")).toContainText("High");
  await chip(dialog, "Labels").click();
  await page.getByRole("option", { name: LABEL }).click();
  await page.keyboard.press("Escape");
  await expect(chip(dialog, "Labels")).toContainText(LABEL);
  await expect(dialog).toBeVisible();

  await dialog.getByRole("switch", { name: "Create more" }).click();

  // First issue: a heading from the `/` menu, created with Ctrl/⌘+Enter in
  // the description.
  await title.fill("Voucher field accepts expired codes");
  const description = dialog.locator(".ProseMirror");
  await description.click();
  await page.keyboard.type("/head");
  await expect(
    page.getByRole("listbox", { name: "Commands" }).getByRole("option", {
      name: "Heading 2",
    })
  ).toBeVisible();
  await page.keyboard.press("Enter");
  await page.keyboard.type("Steps to reproduce");
  await expect(description.locator("h2")).toHaveText("Steps to reproduce");
  await page.keyboard.press("ControlOrMeta+Enter");

  // Create more: still open, text cleared, caret back in the title, the
  // chosen properties kept.
  await expect(title).toHaveValue("");
  await expect(title).toBeFocused();
  await expect(dialog).toBeVisible();
  await expect(chip(dialog, "Status")).toContainText("In progress");
  await expect(chip(dialog, "Priority")).toContainText("High");
  await expect(chip(dialog, "Labels")).toContainText(LABEL);

  // Second issue, from the title this time.
  await title.fill("Voucher field ignores trailing spaces");
  await page.keyboard.press("ControlOrMeta+Enter");
  await expect(title).toHaveValue("");
  await expect(dialog).toBeVisible();

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // Both exist, with the chips' properties.
  const list = await page.request.get(
    `/api/issues/list-all-issues?q=${encodeURIComponent(
      JSON.stringify({ projectId, limit: 50 })
    )}`
  );
  expect(list.ok()).toBe(true);
  const rows = (
    (await list.json()) as {
      rows: {
        title: string;
        status: string;
        priority: string;
        labels: { name: string }[];
        project: { key: string };
        number: number;
      }[];
    }
  ).rows;
  expect(rows.map((r) => r.title).sort()).toEqual([
    "Voucher field accepts expired codes",
    "Voucher field ignores trailing spaces",
  ]);
  for (const r of rows) {
    expect(r.status).toBe("in_progress");
    expect(r.priority).toBe("high");
    expect(r.labels.map((l) => l.name)).toEqual([LABEL]);
  }

  // The `/` heading is stored as Markdown and renders as a heading.
  const first = rows.find((r) => r.title.startsWith("Voucher field accepts"));
  await page.goto(`/en/${key}/issues/${first?.number}`);
  await expect(
    page.locator(".ProseMirror h2", { hasText: "Steps to reproduce" })
  ).toBeVisible();
});

test("global Issues shows 50+ title characters at 1280px and offers New issue", async ({
  page,
}) => {
  const key = `W${Date.now().toString(36).slice(-6).toUpperCase()}`;
  const projectId = await createProject(page, key);
  const created = await page.request.post("/api/issues/create-issue", {
    data: { data: { projectId, title: LONG_TITLE } },
  });
  expect(created.ok()).toBe(true);

  await page.setViewportSize({ width: 1280, height: 800 });
  await page.goto("/en/issues");
  await expect(
    page.locator('[data-slot="sidebar"][data-state="expanded"]')
  ).toBeAttached();

  const link = page.locator(`a[title="${LONG_TITLE}"]`);
  await expect(link).toBeVisible();
  // The link truncates with an ellipsis: compare its box with the width the
  // first 50 characters take in its own font.
  const { shown, needed } = await link.evaluate((el, text) => {
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;
    ctx.font = getComputedStyle(el).font;
    return {
      shown: el.getBoundingClientRect().width,
      needed: ctx.measureText(text.slice(0, 50)).width,
    };
  }, LONG_TITLE);
  expect(shown).toBeGreaterThanOrEqual(needed);

  // Still no horizontal scroll at this width.
  const scroller = page.locator('[data-slot="table-container"]').first();
  expect(
    await scroller.evaluate((el) => el.scrollWidth - el.clientWidth)
  ).toBeLessThanOrEqual(0);

  // New issue is offered here too, with the Project chip.
  await page.getByRole("button", { name: "New issue" }).click();
  const dialog = page.getByRole("dialog", { name: "New issue" });
  await expect(chip(dialog, "Project")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
});

test("new issue button sits in the page header", async ({ page }) => {
  const key = `H${Date.now().toString(36).slice(-6).toUpperCase()}`;
  await createProject(page, key);
  await page.goto(`/en/${key}/issues`);

  const button = page.getByRole("button", { name: "New issue" });
  await expect(button).toHaveCount(1);
  // Same header row as the h1, not inside the table toolbar.
  const header = page
    .getByRole("heading", { level: 1, name: "Issues" })
    .locator("xpath=ancestor::div[contains(@class, 'justify-between')][1]");
  await expect(header.getByRole("button", { name: "New issue" })).toBeVisible();
  // Above the toolbar (its search box), not in it.
  const buttonBox = await button.boundingBox();
  const searchBox = await page.getByRole("textbox").first().boundingBox();
  expect(buttonBox && searchBox && buttonBox.y < searchBox.y).toBe(true);

  await button.click();
  await expect(page.getByRole("dialog", { name: "New issue" })).toBeVisible();
});

const RUN = Math.random().toString(36).slice(2, 6);

/** A project with one environment named `name`; returns ids and paths. */
async function createProjectWithEnvironment(
  page: Page,
  key: string,
  name: string
) {
  const projectId = await createProject(page, key);
  const server = await page.request.post("/api/servers/create-server", {
    data: {
      data: {
        name: `Prefill ${RUN} ${key}`,
        host: "192.0.2.21",
        username: "ops",
        password: "secret",
      },
    },
  });
  const serverId = ((await server.json()) as { data: { id: string } }).data.id;
  const env = await page.request.post("/api/environments/create-environment", {
    data: {
      data: {
        projectId,
        name,
        host: "192.0.2.21:8080",
        url: "https://staging.example.com",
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
  });
  expect(env.ok()).toBe(true);
  const body = (await env.json()) as { data: { id: string; slug: string } };
  return { projectId, envId: body.data.id, slug: body.data.slug };
}

test("New issue from Home never guesses the environment; a failure's Issue button keeps it", async ({
  page,
}) => {
  const key = `P${Date.now().toString(36).slice(-6).toUpperCase()}`;
  const envName = `Prefill ${RUN}`;
  const { envId, slug } = await createProjectWithEnvironment(
    page,
    key,
    envName
  );
  // Opening the environment makes it the most recently used one, which Home
  // used to turn into the New issue default.
  await page.goto(`/en/${key}/${slug}`);
  await expect(page.getByText(envName).first()).toBeVisible();

  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await sql`insert into runs (environment_id, description, status, kind, output, run_at, completed_at)
      values (${envId}, 'Deploy v1', 'failed', 'deploy', 'boom', now(), now())`;
  } finally {
    await sql.end();
  }

  await page.goto("/en");
  await page.getByRole("button", { name: "New issue" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New issue" });
  await expect(dialog.getByLabel("Title")).toBeVisible();
  // The project still defaults to the last-used one; the environment does not.
  await expect(chip(dialog, "Project")).toContainText(`E2E ${key}`);
  await expect(chip(dialog, "Environment")).not.toContainText(envName);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  // An explicit context (the failed run's environment) is kept.
  const row = page.getByRole("listitem").filter({ hasText: envName });
  await row.getByRole("button", { name: "Issue" }).click();
  await expect(chip(dialog, "Environment")).toContainText(envName);
});

test("New issue expands, keeps the form and remembers the size", async ({
  page,
}) => {
  const key = `X${Date.now().toString(36).slice(-6).toUpperCase()}`;
  await createProject(page, key);
  await page.setViewportSize({ width: 1280, height: 720 });
  await page.goto(`/en/${key}/issues`);

  await page.getByRole("button", { name: "New issue" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New issue" });
  const title = dialog.getByLabel("Title");
  await title.fill("Wide dialog keeps what was typed");
  await dialog.locator(".ProseMirror").click();
  await page.keyboard.type("Body text typed before expanding");
  const width = async () => (await dialog.boundingBox())?.width ?? 0;
  expect(await width()).toBeLessThan(800);

  await dialog.getByRole("button", { name: "Expand" }).click();
  await expect.poll(width).toBeGreaterThanOrEqual(1000);
  await expect(title).toHaveValue("Wide dialog keeps what was typed");
  await expect(dialog.locator(".ProseMirror")).toContainText(
    "Body text typed before expanding"
  );
  const create = dialog.getByRole("button", { name: "Create issue" });
  await expect(create).toBeInViewport();
  const main = page.locator("#main-content");
  expect(
    await main.evaluate((el) => el.scrollHeight - el.clientHeight)
  ).toBeLessThanOrEqual(0);

  // Reopen: still expanded, with a fresh form.
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await page.getByRole("button", { name: "New issue" }).first().click();
  await expect(dialog).toBeVisible();
  await expect.poll(width).toBeGreaterThanOrEqual(1000);
  await expect(create).toBeInViewport();

  await dialog.getByRole("button", { name: "Collapse" }).click();
  await expect.poll(width).toBeLessThan(800);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "New issue" }).first().click();
  await expect(dialog).toBeVisible();
  expect(await width()).toBeLessThan(800);
});

for (const viewport of [
  { width: 1280, height: 720 },
  { width: 1920, height: 1080 },
]) {
  test(`expanded New issue: the description editor fills the dialog at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    const key = `X${Date.now().toString(36).slice(-6).toUpperCase()}`;
    await createProject(page, key);
    await page.setViewportSize(viewport);
    await page.goto(`/en/${key}/issues`);

    await page.getByRole("button", { name: "New issue" }).first().click();
    const dialog = page.getByRole("dialog", { name: "New issue" });
    await dialog.getByRole("button", { name: "Expand" }).click();
    const editor = dialog.locator(".ProseMirror");
    await expect(editor).toBeVisible();

    const gaps = await dialog.evaluate((el) => {
      const prose = el.querySelector(".ProseMirror") as HTMLElement;
      const chips = el.querySelector('[role="group"]') as HTMLElement;
      const body = prose.closest(".overflow-y-auto") as HTMLElement;
      return {
        // From the editing surface down to the chip row above the footer.
        gap:
          chips.getBoundingClientRect().top -
          prose.getBoundingClientRect().bottom,
        // One scrollbar at most: an empty description must not overflow.
        bodyOverflow: body.scrollHeight - body.clientHeight,
      };
    });
    expect(gaps.gap).toBeGreaterThanOrEqual(0);
    expect(gaps.gap).toBeLessThanOrEqual(24);
    expect(gaps.bodyOverflow).toBeLessThanOrEqual(1);
  });
}

test("New issue: a long description scrolls inside, Create stays on screen", async ({
  page,
}) => {
  const key = `L${Date.now().toString(36).slice(-6).toUpperCase()}`;
  await createProject(page, key);
  await page.setViewportSize({ width: 1280, height: 600 });
  await page.goto(`/en/${key}/issues`);
  await page.getByRole("button", { name: "New issue" }).first().click();
  const dialog = page.getByRole("dialog", { name: "New issue" });
  await dialog.getByLabel("Title").fill("Long description");
  await dialog.locator(".ProseMirror").click();
  for (let i = 1; i <= 40; i++) {
    await page.keyboard.type(`Line ${i}`);
    await page.keyboard.press("Enter");
  }

  // The collapsed dialog hangs from 12dvh and caps its height from there.
  const box = await dialog.boundingBox();
  if (!box) throw new Error("dialog has no box");
  expect(box.y + box.height).toBeLessThanOrEqual(600);
  const create = dialog.getByRole("button", { name: "Create issue" });
  await expect(create).toBeInViewport({ ratio: 1 });
});
