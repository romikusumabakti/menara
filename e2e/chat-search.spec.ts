import { randomUUID } from "node:crypto";
import { expect, type Locator, type Page, test } from "@playwright/test";
import postgres from "postgres";
import { chatHref } from "../lib/nav-path";
import {
  as,
  choose,
  messageIn,
  only,
  open,
  type Person,
  type Place,
  STILL_PX,
} from "./chat-support";
import { AUTH_FILE, signUpUser } from "./support";

// The search in the chat sidebar. Dana is in one of two projects; the admin
// (`page`) sees both, and has a direct conversation with Dana.

test.use({ storageState: AUTH_FILE });

// Words of this run: the database may hold those of an earlier one.
const RUN = randomUUID().slice(0, 5);
const WORD = `needle${RUN}`;
const DANA = `Dana ${RUN}`;
const SHARED = `ACME ${RUN}`;
const CLOSED = `BETA ${RUN}`;
const PHONE = { width: 390, height: 844 };

const sql = postgres(process.env.DATABASE_URL ?? "", {
  max: 1,
  onnotice: () => {},
});
let dana: Person;
let adminId: string;
let shared: Place;
let closed: Place;
let direct: Place;
let root: string;
let reply: string;

async function addChannel(key: string, name: string) {
  const { id: projectId } = only(
    await sql<{ id: string }[]>`
      insert into projects (key, name) values (${key}, ${name}) returning id`
  );
  const conversation = only(
    await sql<{ id: string }[]>`
      insert into chat_conversations (kind, project_id)
      values ('project', ${projectId}) returning id`
  );
  return { projectId, conversation };
}

/** Messages a minute apart, the last one `minutesAgo`; their ids. */
async function store(
  place: Place,
  authorId: string,
  bodies: string[],
  { minutesAgo = 60, rootId = null as string | null } = {}
): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    insert into chat_messages
      (id, conversation_id, root_id, author_id, body, nonce, created_at)
    select uuidv7(shift), ${place.id}, ${rootId}, ${authorId}, body,
      gen_random_uuid(), (now() + shift) at time zone 'utc'
    from unnest(${bodies}::text[]) with ordinality as input (body, n),
      lateral (select make_interval(
        mins => (${-minutesAgo} + n - ${bodies.length})::int
      ) as shift) as times
    returning id`;
  return rows.map(({ id }) => id).sort();
}

test.beforeAll(async ({ browser, baseURL }) => {
  // A sign-in may wait for the rate limit to reset.
  test.setTimeout(180_000);
  dana = await signUpUser(browser, baseURL, { name: DANA, role: "engineer" });
  adminId = only(
    await sql<{ id: string }[]>`
      select id from users where email = 'admin@example.com'`
  ).id;
  const key = RUN.toUpperCase();
  const acme = await addChannel(`S${key}1`, SHARED);
  shared = acme.conversation;
  closed = (await addChannel(`S${key}2`, CLOSED)).conversation;
  await sql`
    insert into project_members (project_id, user_id)
    values (${acme.projectId}, ${dana.id})`;
  const people = [adminId, dana.id].sort();
  direct = only(
    await sql<{ id: string }[]>`
      insert into chat_conversations (kind, people_key)
      values ('direct', ${people.join(",")}) returning id`
  );
  await sql`
    insert into chat_members ${sql(
      people.map((userId) => ({
        conversation_id: direct.id,
        user_id: userId,
      }))
    )}`;

  const filler = (n: number) =>
    `Release notes, part ${n}. ${"Lorem ipsum dolor sit amet. ".repeat(8)}`;
  // So far from the end that no opening at the end shows them.
  [root = ""] = await store(shared, dana.id, [`Thread about ${RUN} things`], {
    minutesAgo: 900,
  });
  [reply = ""] = await store(shared, adminId, [`In the thread: reply${RUN}`], {
    minutesAgo: 890,
    rootId: root,
  });
  await store(
    shared,
    dana.id,
    Array.from(
      { length: 45 },
      (_, n) =>
        `${filler(n)} Then ${WORD.toUpperCase()}nya${n} came. ${filler(n)}`
    ),
    { minutesAgo: 300 }
  );
  await store(shared, adminId, [`By the admin: ${WORD}`], { minutesAgo: 200 });
  await store(closed, adminId, [`Nobody tells Dana: ${WORD}`], {
    minutesAgo: 190,
  });
  await store(direct, dana.id, [`Between us: ${WORD}`], { minutesAgo: 180 });
  await store(
    shared,
    dana.id,
    Array.from({ length: 30 }, (_, n) => filler(n))
  );
});

test.afterAll(async () => {
  try {
    await sql`
      delete from chat_conversations
      where id in (${shared.id}, ${closed.id}, ${direct.id})`;
    await sql`delete from projects where name in (${SHARED}, ${CLOSED})`;
    await sql`delete from users where name = ${DANA}`;
    await sql`delete from invitations where name = ${DANA}`;
  } finally {
    await sql.end();
  }
});

const field = (page: Page) =>
  page.getByRole("searchbox", { name: "Search messages" });
const results = (page: Page) =>
  page.getByRole("region", { name: "Search results" });
const hits = (page: Page) => results(page).getByRole("listitem");
const conversations = (page: Page) =>
  page.getByRole("navigation", { name: "Conversations" });
const filter = (page: Page, name: string) =>
  page.getByRole("search").getByRole("combobox", { name });
const messages = (page: Page) =>
  page.getByRole("region", { name: `Messages in ${SHARED}` });
const params = (page: Page) =>
  Object.fromEntries(new URL(page.url()).searchParams);
const historyLength = (page: Page) => page.evaluate(() => history.length);

const topOf = (element: Locator) =>
  element.evaluate((e) => e.getBoundingClientRect().top);

test("finds as one types, and opens at the message and in its thread", async ({
  page,
}) => {
  await page.goto("/en/chat");
  await expect(conversations(page)).toBeVisible();
  const before = await historyLength(page);
  await field(page).pressSequentially(WORD, { delay: 30 });
  await expect(hits(page)).toHaveCount(30);
  await expect(conversations(page)).toHaveCount(0);
  expect(params(page)).toEqual({ q: WORD });
  expect(await historyLength(page)).toBe(before);
  await expect(page.getByText("More than 30 messages found")).toBeAttached();

  // Newest first: the direct one, the other channel, the admin's, Dana's.
  await expect(hits(page).nth(0)).toContainText(`Between us: ${WORD}`);
  await expect(hits(page).nth(1)).toContainText(CLOSED);
  const long = hits(page).nth(3);
  await expect(long).toContainText(DANA);
  await expect(long).toContainText(SHARED);
  await expect(long).toContainText("hours ago");
  // The word is in the lines that show.
  const mark = long.locator("mark");
  await expect(mark).toHaveText(WORD.toUpperCase());
  const hidden = await mark.evaluate((e) => {
    const lines = e.parentElement as HTMLElement;
    return (
      e.getBoundingClientRect().bottom - lines.getBoundingClientRect().bottom
    );
  });
  expect(hidden).toBeLessThanOrEqual(1);

  await results(page).getByRole("button", { name: "Load more" }).click();
  await expect(hits(page)).toHaveCount(48);
  await hits(page).filter({ hasText: "nya3 came" }).getByRole("link").click();
  const opened = messages(page)
    .getByRole("article")
    .filter({ hasText: "nya3 came" });
  await expect(opened).toBeInViewport();
  await expect(opened).toHaveAttribute("data-highlighted");
  // Beside what was found.
  await expect(hits(page)).toHaveCount(48);
  await expect(results(page).locator("[aria-current]")).toContainText(
    "nya3 came"
  );

  await field(page).fill(`reply${RUN} thread`);
  await expect(hits(page)).toHaveCount(1);
  await hits(page).getByRole("link").click();
  await expect.poll(() => params(page)).toMatchObject({ t: root, m: reply });
  const thread = page.getByRole("region", { name: "Thread" });
  await expect(
    thread.getByRole("article").filter({ hasText: `reply${RUN}` })
  ).toHaveAttribute("data-highlighted");

  // Back to what was found before, and a reload keeps it.
  await page.goBack();
  await expect(field(page)).toHaveValue(`reply${RUN} thread`);
  await page.reload();
  await expect(field(page)).toHaveValue(`reply${RUN} thread`);
  await expect(hits(page)).toHaveCount(1);
});

test("the keyboard alone: to a result, and out again", async ({ page }) => {
  await page.goto("/en/chat");
  await field(page).focus();
  await page.keyboard.type(WORD);
  await expect(hits(page)).toHaveCount(30);
  // Clear, conversation, person, then the results, in Firefox the scrolled
  // area itself before them.
  const first = hits(page).first().getByRole("link");
  const isFocused = () => first.evaluate((e) => e === document.activeElement);
  for (let n = 0; n < 5 && !(await isFocused()); n++) {
    await page.keyboard.press("Tab");
  }
  await expect(first).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(conversations(page)).toBeVisible();
  await expect(field(page)).toBeFocused();
  await expect(field(page)).toHaveValue("");
  expect(params(page)).toEqual({});
  await page.keyboard.type(WORD);
  await expect(hits(page)).toHaveCount(30);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  await expect(conversations(page)).toBeVisible();
  await expect(field(page)).toBeFocused();
});

test("only in one conversation and by one person, and the link of it", async ({
  page,
  browser,
}) => {
  await page.goto(`/en/chat?q=${WORD}`);
  await expect(hits(page)).toHaveCount(30);
  // Escape in a filter's list is not the end of the search.
  await filter(page, "Conversation").click();
  await expect(page.getByRole("option", { name: SHARED })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("option")).toHaveCount(0);
  await expect(hits(page)).toHaveCount(30);

  await filter(page, "Conversation").click();
  await page.getByRole("option", { name: SHARED }).click();
  await filter(page, "Person").click();
  await page.keyboard.type("E2E Admin");
  await page.getByRole("option", { name: "E2E Admin" }).click();
  await expect(hits(page)).toHaveCount(1);
  await expect(hits(page)).toContainText(`By the admin: ${WORD}`);
  const link = page.url();
  expect(params(page)).toEqual({ q: WORD, in: shared.id, from: adminId });
  await page.reload();
  await expect(hits(page)).toHaveCount(1);
  await expect(filter(page, "Person")).toContainText("E2E Admin");

  await as(browser, dana, async (hers) => {
    await hers.goto(link);
    await expect(hits(hers)).toHaveCount(1);
    // One she may not open tells her nothing, and finds what is hers.
    await hers.goto(`/en/chat?q=${WORD}&in=${closed.id}`);
    await expect(hits(hers)).toHaveCount(30);
    await expect(filter(hers, "Conversation")).toHaveText("Anywhere");
    await expect(hits(hers).filter({ hasText: CLOSED })).toHaveCount(0);
    await hers.goto(`/en/chat?q=${encodeURIComponent("Nobody tells")}`);
    await expect(results(hers)).toContainText("No messages found.");
  });
});

test("a message that its author deletes or edits leaves the results of others", async ({
  page,
  browser,
}) => {
  const word = `secret${RUN}`;
  const [asked = "", edited = ""] = await store(
    shared,
    dana.id,
    [`Deleted with a reply: ${word}`, `Edited: ${word}`],
    { minutesAgo: 20 }
  );
  await store(shared, adminId, ["A reply that keeps it"], {
    minutesAgo: 19,
    rootId: asked,
  });
  // Another conversation is open: only the results show them.
  const search = { q: word, conversationId: null, authorId: null };
  await open(page, direct, { search });
  await expect(hits(page)).toHaveCount(2);

  await as(browser, dana, async (hers) => {
    await open(hers, shared, { messageId: asked, search });
    await expect(hits(hers)).toHaveCount(2);
    await choose(messageIn(messages(hers), "Deleted with a reply"), "Delete");
    await hers
      .getByRole("alertdialog")
      .getByRole("button", { name: "Delete" })
      .click();
    await expect(messageIn(messages(hers), "Message deleted")).toBeVisible();
    await expect(hits(hers)).toHaveCount(1);
    await expect(hits(page)).toHaveCount(1);
    await expect(hits(page)).toContainText("Edited:");

    const answer = await hers.request.post("/api/chat/edit-message", {
      data: { id: edited, body: "Edited: nothing to see" },
    });
    expect(answer.ok(), await answer.text()).toBe(true);
    await expect(results(page)).toContainText("No messages found.");
    await expect(results(hers)).toContainText("No messages found.");
  });
});

test("an older answer never replaces a newer one, and is given up", async ({
  page,
}) => {
  const aborted: string[] = [];
  page.on("requestfailed", (request) => {
    if (request.url().includes("/api/chat/search")) aborted.push(request.url());
  });
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route("**/api/chat/search?*", async (route) => {
    const q = new URL(route.request().url()).searchParams.get("q");
    if (q === WORD) await held;
    await route.continue().catch(() => {});
  });
  await page.goto("/en/chat");
  await field(page).fill(WORD);
  await expect(results(page)).toHaveAttribute("aria-busy", "true");
  await field(page).fill(`reply${RUN}`);
  await expect(hits(page)).toHaveCount(1);
  await expect.poll(() => aborted.length).toBe(1);
  release();
  await page.waitForTimeout(500);
  await expect(hits(page)).toHaveCount(1);
  await expect(hits(page)).toContainText(`reply${RUN}`);
});

test.describe("on a phone", () => {
  test.use({ viewport: PHONE });

  test("goes back to the results at the same place", async ({ page }) => {
    await page.goto("/en/chat");
    await field(page).fill(WORD);
    await expect(hits(page)).toHaveCount(30);
    await results(page).getByRole("button", { name: "Load more" }).click();
    await expect(hits(page)).toHaveCount(48);
    const row = hits(page).filter({ hasText: "nya9 came" });
    await row.evaluate((e) => e.scrollIntoView({ block: "center" }));
    const top = await topOf(row);
    const isBack = async () => {
      await expect(row).toBeInViewport();
      await expect.poll(() => topOf(row)).toBeGreaterThan(top - STILL_PX);
      expect(await topOf(row)).toBeLessThan(top + STILL_PX);
    };

    await row.getByRole("link").click();
    await expect(messages(page)).toBeVisible();
    await expect(results(page)).toBeHidden();
    await page.goBack();
    await isBack();

    await row.getByRole("link").click();
    await expect(messages(page)).toBeVisible();
    await page.getByRole("button", { name: "Back to conversations" }).click();
    await isBack();

    // From another page too.
    await row.getByRole("link").click();
    await expect(messages(page)).toBeVisible();
    await page.keyboard.press("Control+k");
    await page.getByRole("option", { name: "Knowledge" }).first().click();
    await expect(page).toHaveURL(/\/knowledge/);
    await page.goBack();
    await expect(messages(page)).toBeVisible();
    await page.goBack();
    await isBack();
  });
});

test("the command palette opens it with what was typed", async ({ page }) => {
  await page.goto("/en");
  await page.getByRole("button", { name: "Search or jump to…" }).click();
  await page.keyboard.type(`${WORD} admin`);
  await page
    .getByRole("option", { name: `Search messages for "${WORD} admin"` })
    .click();
  await expect(page).toHaveURL(new RegExp(`/chat\\?q=${WORD}\\+admin$`));
  await expect(field(page)).toHaveValue(`${WORD} admin`);
  await expect(hits(page)).toHaveCount(1);
});

test("the command palette keeps the conversation open, where both fit", async ({
  page,
}) => {
  const searchFor = async (text: string) => {
    await page.keyboard.press("Control+k");
    // The second time it may still be fading out.
    await expect(page.locator("[cmdk-input]")).toBeFocused();
    await page.keyboard.type(text);
    await page
      .getByRole("option", { name: `Search messages for "${text}"` })
      .click();
  };
  await open(page, shared);
  await expect(messages(page)).toBeVisible();
  await searchFor(`${WORD} admin`);
  await expect(hits(page)).toHaveCount(1);
  expect(params(page)).toEqual({ c: shared.id, q: `${WORD} admin` });
  await expect(messages(page)).toBeVisible();
  await page.setViewportSize(PHONE);
  await searchFor(`reply${RUN}`);
  await expect(hits(page)).toHaveCount(1);
  await expect(hits(page)).toBeVisible();
  expect(params(page)).toEqual({ q: `reply${RUN}` });
});

test("Arabic: mirrored, with the words marked in joined letters", async ({
  page,
}) => {
  const word = `مرحبا${RUN}`;
  await store(shared, dana.id, [`قال الجميع ${word} بالإصدار الجديد`], {
    minutesAgo: 170,
  });
  for (const viewport of [{ width: 1280, height: 720 }, PHONE]) {
    await page.setViewportSize(viewport);
    await page.goto(
      `/ar${chatHref(null)}?q=${encodeURIComponent("مرحبا")}+${RUN}`
    );
    const region = page.locator('[data-scroll-restoration-id^="chat-search"]');
    await expect(region).toHaveCSS("direction", "rtl");
    await expect(region.getByRole("listitem")).toHaveCount(1);
    await expect(region.locator("mark")).toHaveText(word);
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth
      )
    ).toBeLessThanOrEqual(0);
    // The way to clear it is at the end of the field, which is the left.
    const search = page.getByRole("searchbox");
    const clear = page.getByRole("search").getByRole("button").first();
    const [at, button] = [
      await search.boundingBox(),
      await clear.boundingBox(),
    ];
    expect(button?.x).toBeLessThan(at?.x ?? 0);
  }
});
