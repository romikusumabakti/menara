import { randomUUID } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import postgres from "postgres";
import {
  as,
  choose,
  follow,
  messageIn,
  only,
  open,
  type Person,
  type Place,
  STILL_PX,
  send,
} from "./chat-support";
import { startStorageStub } from "./storage-stub";
import { AUTH_FILE, signUpUser } from "./support";

// Issues and deploys in team chat: the cards under a message, "Discussed in
// chat" on the issue, an issue from a message, and "Discuss in chat". The
// admin (`page`) sees every project, Dana one.

test.use({ storageState: AUTH_FILE });

// Names of this run: the database may hold those of an earlier one.
const RUN = randomUUID().slice(0, 5).toUpperCase();
const DANA = `Dana ${RUN}`;
/** Reads every project and changes none. */
const OTTO = `Otto ${RUN}`;
const SHARED = `W${RUN}1`;
const CLOSED = `W${RUN}2`;

const sql = postgres(process.env.DATABASE_URL ?? "", {
  max: 1,
  onnotice: () => {},
});
let dana: Person;
let otto: Person;
let channel: Place;
let general: Place;
let runId: string;
let stopStorage = async () => {};

/** A project with one issue, and its channel. */
async function addProject(key: string, title: string) {
  const { id: projectId } = only(
    await sql<{ id: string }[]>`
      insert into projects (key, name) values (${key}, ${`ACME ${key}`})
      returning id`
  );
  await sql`
    insert into issues (project_id, number, title, status, type)
    values (${projectId}, 1, ${title}, 'in_progress', 'bug')`;
  const conversation = only(
    await sql<{ id: string }[]>`
      insert into chat_conversations (kind, project_id)
      values ('project', ${projectId}) returning id`
  );
  return { projectId, conversation };
}

test.beforeAll(async ({ browser, baseURL }) => {
  // A sign-in may wait for the rate limit to reset.
  test.setTimeout(180_000);
  stopStorage = await startStorageStub();
  dana = await signUpUser(browser, baseURL, { name: DANA, role: "engineer" });
  otto = await signUpUser(browser, baseURL, { name: OTTO, role: "observer" });
  const shared = await addProject(SHARED, "Import fails at night");
  await addProject(CLOSED, "Nobody tells Dana");
  channel = shared.conversation;
  await sql`
    insert into project_members (project_id, user_id)
    values (${shared.projectId}, ${dana.id})`;
  await sql`
    insert into chat_conversations (kind) values ('general')
    on conflict do nothing`;
  general = only(
    await sql<{ id: string }[]>`
      select id from chat_conversations where kind = 'general'`
  );

  const { id: environmentId } = only(
    await sql<{ id: string }[]>`
      insert into environments (project_id, name, slug, kind)
      values (${shared.projectId}, 'Production', 'live', 'prod') returning id`
  );
  const { id: serverId } = only(
    await sql<{ id: string }[]>`
      insert into servers (name, host, username)
      values (${`Example ${RUN}`}, '192.0.2.5', 'ops') returning id`
  );
  const { id: connectionId } = only(
    await sql<{ id: string }[]>`
      insert into ci_connections (name, provider, forge, base_url)
      values (${`CI ${RUN}`}, 'woodpecker', 'bitbucket',
        ${`https://ci-${RUN.toLowerCase()}.example.com`})
      returning id`
  );
  const component = `acme-${RUN.toLowerCase()}`;
  await sql`
    insert into app_components (component_key, ci_connection_id,
      repo_full_name, bundle_image, notify_secret)
    values (${component}, ${connectionId}, ${`acme/${component}`},
      ${`${component}-deploy`}, 'not-a-secret')`;
  const { id: targetId } = only(
    await sql<{ id: string }[]>`
      insert into deploy_targets (environment_id, component_key, server_id,
        source_branch, deploy_dir, services)
      values (${environmentId}, ${component}, ${serverId}, 'main', '/srv/acme',
        ${["web"]}) returning id`
  );
  runId = only(
    await sql<{ id: string }[]>`
      insert into runs
        (environment_id, description, kind, status, run_at, completed_at)
      values (${environmentId}, 'Deploy v1.2.3', 'deploy', 'failed', now(),
        now()) returning id`
  ).id;
  await sql`
    insert into deployments (target_id, environment_id, run_id, tag, trigger,
      status, started_at, finished_at, chat_posted_at)
    values (${targetId}, ${environmentId}, ${runId}, 'v1.2.3', 'manual',
      'failed', now(), now(), now())`;
});

test.afterAll(async () => {
  try {
    await sql`
      delete from chat_messages where body like ${`%W${RUN}%`}
        or author_id = ${dana.id}`;
    await sql`delete from projects where key in (${SHARED}, ${CLOSED})`;
    await sql`
      delete from app_components where component_key =
        ${`acme-${RUN.toLowerCase()}`}`;
    await sql`delete from ci_connections where name = ${`CI ${RUN}`}`;
    await sql`delete from servers where name = ${`Example ${RUN}`}`;
    await sql`delete from users where name in ${sql([DANA, OTTO])}`;
    await sql`delete from invitations where name in ${sql([DANA, OTTO])}`;
  } finally {
    await stopStorage();
    await sql.end();
  }
});

const CARDS = "Issues and deploys in this message";
const list = (page: Page) =>
  page.getByRole("region", { name: /^Messages in / });
const cardsOf = (page: Page, text: string) =>
  messageIn(list(page), text).getByRole("list", { name: CARDS });

/**
 * Notes, for every message with a card, how many it had when it was added to
 * the page.
 */
const watchCards = (page: Page) =>
  page.addInitScript((label) => {
    const seen: number[] = [];
    Object.assign(window, { cardsSeen: seen });
    new MutationObserver((records) => {
      for (const node of records.flatMap((r) => [...r.addedNodes])) {
        if (!(node instanceof Element)) continue;
        for (const message of node.querySelectorAll("[data-message]")) {
          if (!message.textContent?.includes("Night job")) continue;
          seen.push(
            message.querySelectorAll(`[aria-label="${label}"] a`).length
          );
        }
      }
    }).observe(document, { childList: true, subtree: true });
  }, CARDS);

test("a message shows cards to those who may see what it links to", async ({
  page,
  browser,
}, testInfo) => {
  const body = `Night job: ${CLOSED}-1 and ${SHARED}-1, after ${testInfo.project.use.baseURL}/en/${SHARED}/live/history/${runId}`;
  await send(page, general, body);

  await watchCards(page);
  await open(page, general);
  const cards = cardsOf(page, "Night job").getByRole("link");
  await expect(cards).toHaveCount(3);
  await expect(cards.nth(0)).toContainText("Nobody tells Dana");
  await expect(cards.nth(1)).toContainText("Import fails at night");
  await expect(cards.nth(1)).toContainText("In progress");
  await expect(cards.nth(2)).toContainText("Production");
  await expect(cards.nth(2)).toContainText("v1.2.3");
  await expect(cards.nth(2)).toContainText("Failed");
  // They came with the text, not after it.
  const seen = await page.evaluate(
    () => (window as unknown as { cardsSeen: number[] }).cardsSeen
  );
  expect(seen.length).toBeGreaterThan(0);
  expect(new Set(seen)).toEqual(new Set([3]));

  await as(browser, dana, async (hers) => {
    await open(hers, general);
    const hersCards = cardsOf(hers, "Night job").getByRole("link");
    await expect(hersCards).toHaveCount(2);
    await expect(hers.getByText("Nobody tells Dana")).toHaveCount(0);
    await hersCards.nth(1).click();
    await expect(hers).toHaveURL(new RegExp(`/live/history/${runId}$`));
  });

  await cards.nth(1).click();
  await expect(page).toHaveURL(new RegExp(`/${SHARED}/issues/1$`));
});

test("cards that an edit adds above move nothing that is being read", async ({
  page,
  browser,
}) => {
  await as(browser, dana, async (hers) => {
    const early = await send(hers, channel, "To be edited");
    for (let n = 1; n <= 30; n++) await send(hers, channel, `Line ${n}.`);
    await open(page, channel, { messageId: early });
    await expect(messageIn(list(page), "To be edited")).toBeInViewport();
    const reading = messageIn(list(page), "Line 20.");
    await reading.scrollIntoViewIfNeeded();
    await list(page).hover();
    await page.mouse.wheel(0, 300);
    await expect(messageIn(list(page), "To be edited")).not.toBeInViewport();
    await expect(reading).toBeInViewport();
    await page.waitForTimeout(500);
    const place = await follow(reading);
    const edited = await hers.request.post("/api/chat/edit-message", {
      data: { id: early, body: `Edited ${SHARED}-1` },
    });
    expect(edited.ok(), await edited.text()).toBe(true);
    await expect(cardsOf(page, "Edited")).toBeAttached();
    expect(await place.stop()).toBeLessThan(STILL_PX);
  });
});

test("an issue lists the channel messages that name it", async ({
  page,
  browser,
}) => {
  const root = await send(page, channel, "Who looks at the night?");
  await as(browser, dana, async (hers) => {
    const reply = await hers.request.post("/api/chat/send-message", {
      data: {
        conversationId: channel.id,
        rootId: root,
        body: `I take **${SHARED}-1**`,
        nonce: randomUUID(),
      },
    });
    expect(reply.ok(), await reply.text()).toBe(true);
  });

  await page.goto(`/en/${SHARED}/issues/1`);
  const discussed = page.getByRole("region", { name: "Discussed in chat" });
  const newest = discussed.getByRole("link").first();
  await expect(newest).toContainText(`I take ${SHARED}-1`);
  await expect(newest).toContainText(DANA);
  await expect(newest).toContainText(`ACME ${SHARED}`);
  await newest.click();
  await expect(page).toHaveURL(new RegExp(`t=${root}`));
  const reply = messageIn(
    page.getByRole("region", { name: "Thread" }),
    "I take"
  );
  await expect(reply).toBeInViewport();
});

test("a link to a comment ends at it, below what was said in chat", async ({
  page,
}) => {
  const { id: issueId } = only(
    await sql<{ id: string }[]>`
      insert into issues (project_id, number, title, status, type)
      select id, 2, 'Totals are off', 'in_progress', 'bug'
      from projects where key = ${SHARED} returning id`
  );
  await sql`
    insert into issue_comments (issue_id, body, created_at)
    select ${issueId}, 'Comment ' || n, now() + n * interval '1 second'
    from generate_series(1, 30) n`;
  const { id: commentId } = only(
    await sql<{ id: string }[]>`
      select id from issue_comments
      where issue_id = ${issueId} and body = 'Comment 15'`
  );
  for (let n = 1; n <= 10; n++) {
    await send(page, channel, `${SHARED}-2 again, ${n}`);
  }
  // Slower than the rest of the issue, and there before the scroll is over.
  await page.route("**/api/chat/list-issue-discussions?*", async (route) => {
    await new Promise((resolve) => setTimeout(resolve, 150));
    await route.continue();
  });

  await page.goto(`/en/${SHARED}/issues/2?comment=${commentId}`);
  const comment = page.locator(`#comment-${commentId}`);
  await expect(comment).toBeFocused();
  await expect(
    page.getByRole("region", { name: "Discussed in chat" }).getByRole("link")
  ).toHaveCount(10);
  // Once nothing moves any more, it is where centering it puts it.
  await page.waitForTimeout(1500);
  await expect(comment).toBeInViewport({ ratio: 1 });
  const off = await comment.evaluate((element) => {
    const { top } = element.getBoundingClientRect();
    element.scrollIntoView({ block: "center", behavior: "instant" });
    return Math.abs(element.getBoundingClientRect().top - top);
  });
  expect(off).toBeLessThan(STILL_PX);
});

test("an issue opens when chat fails", async ({ page }) => {
  let asked = 0;
  await page.route("**/api/chat/list-issue-discussions?*", (route) => {
    asked++;
    return route.fulfill({ status: 500, json: { error: "down" } });
  });
  await page.goto(`/en/${SHARED}/issues/1`);
  await expect(page.getByText("No comments yet")).toBeVisible();
  await expect(
    page.getByRole("region", { name: "Discussed in chat" })
  ).toHaveCount(0);
  // Nor is it asked again once the issue is there: it would come late.
  await page.waitForTimeout(1500);
  expect(asked).toBe(1);
});

const messageBox = (page: Page) =>
  page.locator('[data-slot="chat-composer"] .ProseMirror');
const issueForm = (page: Page) => page.getByRole("dialog");
const issuesTitled = (title: string) =>
  sql<{ key: string; number: number; description: string }[]>`
    select p.key, i.number, i.description from issues i
    join projects p on p.id = i.project_id where i.title = ${title}`;
/** What is stored of the person's own in the conversation, after a send. */
const bodyOf = async (person: Person, place: Place) =>
  only(
    await sql<{ body: string }[]>`
      select body from chat_messages
      where author_id = ${person.id} and conversation_id = ${place.id}
      order by id desc limit 1`
  ).body;

test("an issue is made from a message, with a link back", async ({
  page,
  browser,
}) => {
  const title = `Night import fails W${RUN}`;
  const id = await send(
    page,
    channel,
    `**${title}**\n\nAsk [@${DANA}](/people/${dana.id}).`
  );
  await as(browser, dana, async (hers) => {
    await open(hers, channel);
    const message = messageIn(list(hers), title);
    await choose(message, "Create issue");
    const form = issueForm(hers);
    await expect(form.getByLabel("Title")).toBeFocused();
    await expect(form.getByLabel("Title")).toHaveValue(title);
    await expect(form.locator(".ProseMirror")).toContainText(`Ask ${DANA}.`);
    await expect(
      form.locator("button", { hasText: `ACME ${SHARED}` })
    ).toBeVisible();

    // Left with Escape: nothing is made, and the message has the focus.
    await hers.keyboard.press("Escape");
    await expect(form).toHaveCount(0);
    await expect(message).toBeFocused();
    expect(await issuesTitled(title)).toHaveLength(0);

    await choose(message, "Create issue");
    await expect(form.getByLabel("Title")).toBeFocused();
    await hers.keyboard.press("End");
    await hers.keyboard.type(" again");
    // Something happens in the channel meanwhile.
    await send(page, channel, `Meanwhile W${RUN}`);
    await expect(
      hers.locator("[data-message]").filter({ hasText: `Meanwhile W${RUN}` })
    ).toBeAttached();
    await expect(form.getByLabel("Title")).toHaveValue(`${title} again`);
    await hers.keyboard.press("ControlOrMeta+Enter");
    await expect(hers.getByText("Issue created")).toBeVisible();
    await expect(form).toHaveCount(0);
    await expect(message).toBeFocused();

    const made = only(await issuesTitled(`${title} again`));
    expect(made.key).toBe(SHARED);
    expect(made.description).not.toContain("/people/");
    // Who can edit the issue has its text in the editor, where a click on a
    // link does not follow it.
    await as(browser, otto, async (his) => {
      await his.goto(`/en/${made.key}/issues/${made.number}`);
      await his.getByRole("link", { name: "Message in chat" }).click();
      await expect(his).toHaveURL(new RegExp(`/en/chat\\?c=.*m=${id}`));
      await expect(messageIn(list(his), title)).toBeInViewport();
    });
  });
  // Nothing was written in the channel for it.
  const last = only(
    await sql<{ body: string }[]>`
      select body from chat_messages where conversation_id = ${channel.id}
      order by id desc limit 1`
  );
  expect(last.body).toBe(`Meanwhile W${RUN}`);
});

test("an issue from General waits for its project, and an observer has none", async ({
  page,
  browser,
}) => {
  const title = `Where does this go W${RUN}`;
  await send(page, general, title);
  await open(page, general);
  await choose(messageIn(list(page), title), "Create issue");
  const form = issueForm(page);
  const create = form.getByRole("button", { name: "Create issue" });
  await expect(create).toBeDisabled();
  await form.locator("button", { hasText: "Project" }).click();
  await page.getByRole("option", { name: CLOSED }).click();
  await expect(create).toBeEnabled();
  await create.click();
  await expect(form).toHaveCount(0);
  expect(only(await issuesTitled(title)).key).toBe(CLOSED);

  await as(browser, otto, async (his) => {
    await open(his, general);
    await messageIn(list(his), title).click({ button: "right" });
    await expect(
      his.getByRole("menuitem", { name: "Copy text" })
    ).toBeVisible();
    await expect(
      his.getByRole("menuitem", { name: "Create issue" })
    ).toHaveCount(0);
  });
});

test("an issue is discussed with what was half written, and the link once", async ({
  browser,
}, testInfo) => {
  const link = `${testInfo.project.use.baseURL}/en/${SHARED}/issues/1`;
  await as(browser, dana, async (page) => {
    await open(page, channel);
    await messageBox(page).click();
    await page.keyboard.type("Half a thou");
    await page.getByTestId("chat-file-input").setInputFiles({
      name: "log.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("one line"),
    });
    const file = page.locator("[data-file-chip]");
    await expect(file).toContainText("log.txt");
    // In the app, since a file lives as long as the tab.
    const discuss = async () => {
      await page.getByRole("button", { name: "Discuss in chat" }).click();
      await expect(page).toHaveURL(new RegExp(`/en/chat\\?c=${channel.id}$`));
      await expect(messageBox(page)).toBeFocused();
      await expect(messageBox(page).getByText(link)).toHaveCount(1);
    };
    await send(page, channel, `${SHARED}-1 W${RUN}`);
    await messageIn(list(page), `${SHARED}-1 W${RUN}`)
      .getByRole("list", { name: CARDS })
      .getByRole("link")
      .click();
    await discuss();
    await page.goBack();
    await discuss();
    await expect(messageBox(page)).toContainText("Half a thou");
    await expect(file).toContainText("log.txt");

    await page.keyboard.type("what now?");
    await page.keyboard.press("Enter");
    const sent = page
      .locator("[data-message]")
      .filter({ hasText: "what now?" });
    await expect(sent.getByRole("list", { name: CARDS })).toContainText(
      "Import fails at night"
    );
    // The words are beside the link, not in it.
    await expect(
      sent.getByRole("link", { name: link, exact: true })
    ).toBeVisible();
    await expect(sent).toContainText("log.txt");
    expect(await bodyOf(dana, channel)).toMatch(
      /^Half a thou\n\n\[(\S+)\]\(\1\)\u00a0what now\?$/
    );
  });
});

test("a deploy is discussed from its page and its row, by an observer too", async ({
  browser,
}, testInfo) => {
  const path = `/${SHARED}/live/history/${runId}`;
  const link = `${testInfo.project.use.baseURL}/en${path}`;
  await as(browser, otto, async (page) => {
    await page.goto(`/en${path}`);
    await page.getByRole("button", { name: "Discuss in chat" }).click();
    await expect(messageBox(page)).toBeFocused();
    await expect(messageBox(page)).toHaveText(link);

    await page.goto(`/en/${SHARED}/live/deploys`);
    await page.getByRole("button", { name: "Actions for v1.2.3" }).click();
    // With the keyboard: up from the first entry is the last one.
    await expect(page.getByRole("menuitem").first()).toBeVisible();
    await page.keyboard.press("ArrowUp");
    await expect(
      page.getByRole("menuitem", { name: "Discuss in chat" })
    ).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page).toHaveURL(new RegExp(`/en/chat\\?c=${channel.id}$`));
    await expect(messageBox(page)).toBeFocused();
    await expect(messageBox(page)).toHaveText(link);
    await page.keyboard.press("Enter");
    const sent = page
      .locator("[data-message]")
      .filter({ has: page.getByRole("link", { name: link }) });
    await expect(sent.getByRole("list", { name: CARDS })).toContainText(
      "v1.2.3"
    );
    expect(await bodyOf(otto, channel)).toBe(link);
  });
});

test("neither is offered while impersonating", async ({
  page: admin,
  browser,
  baseURL,
}) => {
  const context = await browser.newContext({ storageState: AUTH_FILE });
  try {
    const page = await context.newPage();
    const acted = await page.request.post("/api/auth/admin/impersonate-user", {
      data: { userId: dana.id },
      headers: { origin: baseURL ?? "" },
    });
    expect(acted.ok()).toBe(true);
    await page.goto(`/en/${SHARED}/issues/1`);
    await expect(page.getByText("No comments yet")).toBeVisible();
    await expect(
      page.getByRole("button", { name: "Discuss in chat" })
    ).toHaveCount(0);
    await send(admin, channel, `To be read W${RUN}`);
    await open(page, channel);
    await messageIn(list(page), `To be read W${RUN}`).click({
      button: "right",
    });
    await expect(
      page.getByRole("menuitem", { name: "Copy text" })
    ).toBeVisible();
    await expect(
      page.getByRole("menuitem", { name: "Create issue" })
    ).toHaveCount(0);
  } finally {
    await context.close();
  }
});

/** With an assistant, and the issue from Jira: every button a header can have. */
async function withAllButtons(page: Page) {
  const patch = (path: string, over: (answer: object) => object) =>
    page.route(`**/api/${path}*`, async (route) => {
      const response = await route.fetch();
      await route.fulfill({ response, json: over(await response.json()) });
    });
  await patch("assistant/allowance", (answer) => ({
    ...answer,
    enabled: true,
  }));
  await patch("issues/get-issue-detail", (answer) => ({
    ...answer,
    jiraKey: "JIRA-1",
  }));
  await patch("integrations/jira/get-jira-link", () => ({
    connection: { id: "c", name: "Jira", baseUrl: "https://jira.example.com" },
  }));
}

for (const [locale, discuss] of [
  ["en", "Discuss in chat"],
  ["ar", "ناقش في الدردشة"],
] as const) {
  test(`the headers of an issue and a deploy have room for every button in ${locale}`, async ({
    page,
  }) => {
    await withAllButtons(page);
    for (const path of ["issues/1", `live/history/${runId}`]) {
      for (const width of [360, 640, 1100]) {
        await page.setViewportSize({ width, height: 740 });
        await page.goto(`/${locale}/${SHARED}/${path}`);
        const title = page.locator("#main-content h1");
        const button = page.locator("#main-content button", {
          hasText: discuss,
        });
        await expect(button).toBeVisible();
        const all = button.locator("..").locator(":scope > button, :scope > a");
        await expect(all).toHaveCount(3);
        const words = await title.boundingBox();
        if (!words) throw new Error("no title");
        expect(words.width).toBeGreaterThanOrEqual(width === 360 ? 70 : 120);
        for (const one of await all.all()) {
          const press = await one.boundingBox();
          if (!press) throw new Error("no button");
          expect(press.x).toBeGreaterThanOrEqual(0);
          expect(press.x + press.width).toBeLessThanOrEqual(width);
          // Beside the title, on the side where a line ends.
          if (locale === "ar") {
            expect(press.x + press.width).toBeLessThanOrEqual(words.x);
          } else {
            expect(press.x).toBeGreaterThanOrEqual(words.x + words.width);
          }
        }
        const overflows = await page
          .locator("#main-content")
          .evaluate((main) => main.scrollWidth > main.clientWidth);
        expect(overflows).toBe(false);
      }
    }
  });
}
