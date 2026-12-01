import { expect, type Page, test } from "@playwright/test";
import postgres from "postgres";
import { type AssistantStub, startAssistantStub } from "./assistant-stub";
import { AUTH_FILE } from "./support";

test.use({ storageState: AUTH_FILE });

// The Assistant and Knowledge landings share one hero position, so switching
// between them doesn't move the title or the box (fixed top offset, not
// vertical centering; see lib/landing.ts).

const COLLECTION = "e2e-landing";
const PROJECT_KEY = "LAND";
let stub: AssistantStub;

function db() {
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  return postgres(url, { max: 1, onnotice: () => {} });
}

test.beforeAll(async ({ browser, baseURL }) => {
  stub = await startAssistantStub();
  // The assistant landing needs a project the admin belongs to.
  const context = await browser.newContext({
    baseURL,
    storageState: AUTH_FILE,
  });
  try {
    const projects = await context.request.get(
      "/api/project-catalog/list-projects"
    );
    if (!(projects.ok() && (await projects.text()).includes(PROJECT_KEY))) {
      const created = await context.request.post(
        "/api/project-catalog/add-project",
        { data: { data: { name: "E2E Landing", key: PROJECT_KEY } } }
      );
      expect(created.ok()).toBe(true);
    }
  } finally {
    await context.close();
  }
  // The Knowledge landing needs at least one collection (else: empty state).
  const sql = db();
  try {
    await sql`insert into knowledge_collections (name, rank)
      select ${COLLECTION}, 'a0'
      where not exists (select 1 from knowledge_collections where name = ${COLLECTION})`;
  } finally {
    await sql.end();
  }
});

test.afterAll(async () => {
  await stub.close();
  const sql = db();
  try {
    await sql`delete from knowledge_collections where name = ${COLLECTION}`;
  } finally {
    await sql.end();
  }
});

test.beforeEach(async ({ page }) => {
  const saved = await page.request.put("/api/assistant-settings", {
    data: {
      enabled: true,
      provider: "openai-compatible",
      baseUrl: stub.baseUrl,
      apiKey: "e2e-stub-key",
      model: "stub-model",
      prices: { input: 1, output: 1, cacheRead: 1, cacheWrite: 1 },
      dailyCapUsd: 5,
    },
  });
  expect(((await saved.json()) as { success: boolean }).success).toBe(true);
});

async function headingTop(page: Page, path: string, name: string) {
  await page.goto(path);
  const heading = page.getByRole("heading", { name });
  await expect(heading).toBeVisible();
  const box = await heading.boundingBox();
  if (!box) throw new Error(`no box for ${name}`);
  return box.y;
}

for (const viewport of [
  { width: 1280, height: 800 },
  { width: 1920, height: 1080 },
]) {
  test(`assistant and knowledge headings line up at ${viewport.width}x${viewport.height}`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    const assistant = await headingTop(
      page,
      "/en/assistant",
      "What can I help with?"
    );
    const knowledge = await headingTop(
      page,
      "/en/knowledge",
      "Team knowledge base"
    );
    expect(Math.abs(assistant - knowledge)).toBeLessThanOrEqual(4);
  });
}
