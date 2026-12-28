import { expect, type Page, test } from "@playwright/test";
import { AUTH_FILE, expectNoPageScroll } from "./support";

test.use({ storageState: AUTH_FILE, viewport: { width: 1254, height: 607 } });

// Shared page rules: one toolbar rhythm, a view switch that stays busy until
// the new view is there, one sidebar frame, and lists that scroll on their own
// instead of the page. Lists are stubbed at the API.

const many = <T>(count: number, make: (i: number) => T) =>
  Array.from({ length: count }, (_, i) => make(i));

/** The list region scrolls, the page does not. */
async function expectOnlyScrolls(page: Page, scroller: string) {
  await expectNoPageScroll(page);
  const region = page.locator(scroller).locator("visible=true").first();
  expect(
    await region.evaluate((el) => el.scrollHeight - el.clientHeight)
  ).toBeGreaterThan(50);
}

const TABLE = '#main-content [data-slot="table-container"]';

async function stubGuests(page: Page) {
  await page.route("**/api/proxmox/discovered**", (route) =>
    route.fulfill({
      json: many(33, (i) => ({
        id: `00000000-0000-4000-8000-0000000000${10 + i}`,
        connectionId: "c1",
        connectionName: "Proxmox Alpha",
        node: "node-consulting",
        vmid: 100 + i,
        type: "qemu",
        name: `APPSERVER${100 + i}`,
        status: "stopped",
        addresses: [{ address: `192.0.2.${i + 1}`, source: "name" }],
        hiddenAt: null,
        cpu: 0,
        mem: 0,
        maxmem: 0,
      })),
    })
  );
}

test("New issue starts in the title", async ({ page }) => {
  await page.goto("/en/projects");
  const key = `U${Date.now().toString(36).slice(-5).toUpperCase()}`;
  const created = await page.request.post("/api/project-catalog/add-project", {
    data: { data: { name: `E2E ${key}`, key } },
  });
  expect(created.ok()).toBe(true);
  await page.goto(`/en/${key}/issues`);
  await page.getByRole("button", { name: "New issue" }).click();
  await expect(
    page.getByRole("dialog").getByRole("textbox", { name: "Title" })
  ).toBeFocused();
});

test("the issues toolbar keeps its spacing between list and board", async ({
  page,
}) => {
  const gap = () =>
    page
      .locator('#main-content [data-slot="table-toolbar"]')
      .evaluate((el) => getComputedStyle(el).columnGap, undefined, {
        timeout: 5000,
      });
  await page.goto("/en/issues");
  expect(await gap()).toBe("8px");
  await page.goto("/en/issues?view=board");
  expect(await gap()).toBe("8px");
});

test("switching views marks the choice at once and stays busy until it shows", async ({
  page,
}) => {
  await page.goto("/en/issues");
  const board = page.getByRole("radio", { name: "Board" });
  await expect(board).toBeVisible();
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/issues/count-issues-by-status**", async (route) => {
    await held;
    await route.continue();
  });
  await board.click();
  await expect(board).toHaveAttribute("aria-checked", "true");
  // Longer than the flash the fade used to be.
  await page.waitForTimeout(400);
  await expect(
    page.locator('#main-content [aria-busy="true"]').first()
  ).toBeVisible();
  release();
  await expect(page).toHaveURL(/view=board/);
  await expect(page.locator('#main-content [aria-busy="true"]')).toHaveCount(0);
});

test("pointing at a view loads it before the click", async ({ page }) => {
  await page.goto("/en/issues");
  const counted = page.waitForRequest(/count-issues-by-status/, {
    timeout: 5000,
  });
  await page.getByRole("radio", { name: "Board" }).hover();
  await counted;
  await expect(page).toHaveURL(/\/en\/issues$/);
});

test("Discovered: only the table scrolls and the actions stay in view", async ({
  page,
}) => {
  await stubGuests(page);
  await page.goto("/en/servers?tab=discovered");
  const hide = page.getByRole("button", { name: "Hide", exact: true }).first();
  await expect(hide).toBeVisible();
  await expectOnlyScrolls(page, TABLE);
  const [button, table] = await Promise.all([
    hide.boundingBox(),
    page.locator(TABLE).locator("visible=true").first().boundingBox(),
  ]);
  if (!button || !table) throw new Error("no table or button");
  expect(button.x + button.width).toBeLessThanOrEqual(table.x + table.width);
});

test("Discovered: every column fits without scrolling sideways", async ({
  page,
}) => {
  const GiB = 1024 ** 3;
  await page.route("**/api/proxmox/discovered**", (route) =>
    route.fulfill({
      json: many(33, (i) => ({
        id: `00000000-0000-4000-8000-0000000000${10 + i}`,
        connectionId: "c1",
        connectionName: "Proxmox ACME 55",
        node: "acmeconsultingv2",
        vmid: 100 + i,
        type: "qemu",
        name: `DEVACMEAPI${100 + i}`,
        status: i % 3 === 0 ? "stopped" : "running",
        addresses: [
          {
            address: `192.168.255.${100 + i}`,
            source: i % 5 === 0 ? "config" : "name",
          },
        ],
        hiddenAt: null,
        cpu: 0.05,
        mem: 11.5 * GiB,
        maxmem: 12 * GiB,
      })),
    })
  );
  await page.goto("/en/servers?tab=discovered");
  await expect(
    page.getByRole("button", { name: "Hide", exact: true }).first()
  ).toBeVisible();
  const table = page.locator(TABLE).locator("visible=true").first();
  // A Full HD laptop at 125% scaling, then a small window.
  for (const width of [1536, 1254]) {
    await page.setViewportSize({ width, height: 743 });
    await expect
      .poll(() => table.evaluate((el) => el.scrollWidth - el.clientWidth))
      .toBe(0);
  }
});

test("Discovered: link suggestions never squeeze the table away", async ({
  page,
}) => {
  await stubGuests(page);
  await page.route("**/api/proxmox/suggestions**", (route) =>
    route.fulfill({
      json: many(12, (i) => ({
        serverId: `00000000-0000-4000-8000-0000000001${10 + i}`,
        serverName: `server-${i}`,
        kind: "guessed",
        guests: [],
        current: null,
      })),
    })
  );
  await page.goto("/en/servers?tab=discovered");
  await expect(page.getByText("server-0", { exact: true })).toBeVisible();
  const table = page.locator(TABLE).locator("visible=true").first();
  await table.scrollIntoViewIfNeeded();
  expect((await table.boundingBox())?.height ?? 0).toBeGreaterThan(120);
});

test("Activity: only the feed scrolls", async ({ page }) => {
  await page.route("**/api/activity/**", (route) =>
    route.fulfill({
      json: {
        items: many(40, (i) => ({
          id: `00000000-0000-4000-8000-0000000002${10 + i}`,
          action: "profile.updated",
          data: {},
          actorId: null,
          actorName: null,
          actorImage: null,
          createdAt: new Date().toISOString(),
        })),
        nextCursor: null,
        total: 40,
      },
    })
  );
  await page.goto("/en/admin/activity");
  await expect(page.getByText("40 events")).toBeVisible();
  await expectOnlyScrolls(page, '#main-content [data-slot="activity-feed"]');
});

test("Services: only the table scrolls", async ({ page }) => {
  await page.route("**/api/service-catalog/overview**", (route) =>
    route.fulfill({
      json: many(24, (i) => ({
        key: `portal-${i}`,
        repoFullName: `acme/portal-${i}`,
        pipelineMode: "custom",
        ciConnectionName: "CI Alpha",
        lastBuild: null,
        projectCount: 1,
        environmentCount: 2,
      })),
    })
  );
  await page.goto("/en/admin/services");
  await expect(page.getByText("24 services")).toBeVisible();
  await expectOnlyScrolls(page, TABLE);
  // One search box over both the key and the repository.
  await page.getByPlaceholder("Search services").fill("acme/portal-23");
  await expect(page.getByText("1 service", { exact: true })).toBeVisible();
  await expect(page.getByRole("link", { name: "portal-23" })).toBeVisible();
});

test("Proxmox connections: only the table scrolls", async ({ page }) => {
  await page.route("**/api/proxmox/connections**", (route) =>
    route.fulfill({
      json: many(24, (i) => ({
        id: `c${i}`,
        name: `proxmox-${i}`,
        apiUrl: `https://proxmox-${i}.example.com:8006`,
        lastSyncAt: null,
        lastErrorCode: null,
        lastErrorParams: null,
        guestCount: 3,
      })),
    })
  );
  await page.goto("/en/admin/proxmox");
  await expect(page.getByText("24 connections")).toBeVisible();
  await expectOnlyScrolls(page, TABLE);
});

test("CI connections: only the table scrolls", async ({ page }) => {
  await page.route("**/api/ci-connections", (route) =>
    route.fulfill({
      json: many(24, (i) => ({
        id: `c${i}`,
        name: `ci-${i}`,
        provider: "woodpecker",
        forge: "bitbucket",
        baseUrl: `https://ci-${i}.example.com`,
        hasApiToken: true,
        forgeUsername: "bot",
        hasForgeToken: true,
      })),
    })
  );
  await page.goto("/en/admin/ci");
  await expect(page.getByText("24 connections")).toBeVisible();
  await expectOnlyScrolls(page, TABLE);
});

/** Empty collections, deleted at the end: a long tree would outlive the test. */
async function createCollections(page: Page, count: number) {
  const prefix = `e2e-${Date.now().toString(36)}`;
  const ids: string[] = [];
  for (let n = 0; n < count; n++) {
    const created = await page.request.post(
      "/api/knowledge/create-collection",
      { data: { data: { name: `${prefix}-${n}` } } }
    );
    expect(created.ok(), await created.text()).toBe(true);
    const { data } = (await created.json()) as { data: { id: string } };
    ids.push(data.id);
  }
  return {
    async [Symbol.asyncDispose]() {
      for (const id of ids) {
        const deleted = await page.request.post(
          "/api/knowledge/delete-collection",
          { data: { id } }
        );
        expect(deleted.ok(), await deleted.text()).toBe(true);
      }
    },
  };
}

test("the Assistant and Knowledge sidebars share one frame", async ({
  page,
}) => {
  // Turned on but never asked anything, so no provider is called.
  const saved = await page.request.put("/api/assistant-settings", {
    data: {
      enabled: true,
      provider: "openai-compatible",
      baseUrl: "http://127.0.0.1:9/v1",
      apiKey: "e2e-unused-key",
      model: "stub-model",
      prices: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
      dailyCapUsd: 5,
    },
  });
  expect(saved.ok(), await saved.text()).toBe(true);
  const frame = async (control: string) => {
    const sidebar = page.locator("#main-content aside").first();
    const box = await sidebar.locator(control).first().boundingBox();
    const outer = await sidebar.boundingBox();
    const search = await sidebar
      .locator('[data-slot="input-group"]')
      .first()
      .boundingBox();
    if (!box || !outer || !search) throw new Error("no sidebar");
    return {
      left: Math.round(box.x - outer.x),
      top: Math.round(box.y - outer.y),
      width: Math.round(box.width),
      height: Math.round(box.height),
      searchTop: Math.round(search.y - outer.y),
      searchWidth: Math.round(search.width),
    };
  };
  // Knowledge shows its controls once a collection exists.
  await using _collections = await createCollections(page, 1);
  await page.goto("/en/knowledge");
  await expect(
    page.locator('#main-content aside a[href*="/knowledge/new"]').first()
  ).toBeVisible();
  const knowledge = await frame('a[href*="/knowledge/new"]');
  await page.goto("/en/assistant");
  await expect(page.getByRole("button", { name: "New chat" })).toBeVisible();
  expect(await frame("button")).toEqual(knowledge);
});

test("Knowledge: a long tree leaves room for the page on a narrow screen", async ({
  page,
}) => {
  await using _collections = await createCollections(page, 12);
  await page.setViewportSize({ width: 390, height: 800 });
  await page.goto("/en/knowledge");
  await expect(
    page.locator('#main-content aside a[href*="/knowledge/new"]').first()
  ).toBeVisible();
  const main = await page.locator("#main-content main").boundingBox();
  expect(main?.height ?? 0).toBeGreaterThan(300);
});
