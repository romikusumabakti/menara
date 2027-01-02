import { randomUUID } from "node:crypto";
import {
  expect,
  type Locator,
  type Page,
  type Route,
  test,
} from "@playwright/test";
import postgres from "postgres";
import { chatHref } from "../lib/nav-path";
import {
  as,
  choose,
  follow,
  gate,
  messageIn,
  only,
  open,
  type Person,
  type Place,
  STILL_PX,
  send,
  storedIn,
  write,
} from "./chat-support";
import { AUTH_FILE, expectSideBySide, signUpUser } from "./support";

// Team chat between people with sessions of their own: the admin (`page`),
// Dana and Eli, who are in the projects made here. Every test writes in the
// channel of its own project, and all of it is deleted at the end.

test.use({ storageState: AUTH_FILE });

// Names of this run: the database may hold those of an earlier one.
const RUN = randomUUID().slice(0, 5).toUpperCase();
const DANA = `Dana ${RUN}`;
const ELI = `Eli ${RUN}`;
type Channel = Place & { projectId: string; name: string };

const sql = postgres(process.env.DATABASE_URL ?? "", {
  max: 1,
  onnotice: () => {},
});
const projectIds: string[] = [];
let dana: Person;
let eli: Person;

test.beforeAll(async ({ browser, baseURL }) => {
  // Two sign-ins, and each may wait for the rate limit to reset.
  test.setTimeout(180_000);
  dana = await signUpUser(browser, baseURL, { name: DANA, role: "engineer" });
  eli = await signUpUser(browser, baseURL, { name: ELI, role: "engineer" });
});

test.afterAll(async () => {
  try {
    await sql`delete from projects where id = any(${projectIds})`;
    await sql`delete from users where name in (${DANA}, ${ELI})`;
    await sql`delete from invitations where name in (${DANA}, ${ELI})`;
  } finally {
    await sql.end();
  }
});

/** A project of Dana and Eli, and its channel. */
async function addChannel(): Promise<Channel> {
  // Two digits: no name is the beginning of another.
  const n = projectIds.length + 10;
  const name = `ACME ${RUN} ${n}`;
  const { id: projectId } = only(
    await sql<{ id: string }[]>`
      insert into projects (key, name) values (${`C${RUN}${n}`}, ${name})
      returning id`
  );
  projectIds.push(projectId);
  await sql`
    insert into project_members (project_id, user_id)
    values (${projectId}, ${dana.id}), (${projectId}, ${eli.id})`;
  const { id } = only(
    await sql<{ id: string }[]>`
      insert into chat_conversations (kind, project_id)
      values ('project', ${projectId}) returning id`
  );
  return { id, projectId, name };
}

/**
 * Dana's messages, oldest first, straight in the database: no browser is told
 * of them. Returns their ids.
 */
async function store(
  channel: Channel,
  bodies: string[],
  { minutesAgo = 60, rootId = null as string | null } = {}
): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    insert into chat_messages
      (id, conversation_id, root_id, author_id, body, nonce, created_at)
    select uuidv7(shift), ${channel.id}, ${rootId}, ${dana.id}, body,
      gen_random_uuid(), (now() + shift) at time zone 'utc'
    from unnest(${bodies}::text[]) with ordinality as input (body, n),
      lateral (select make_interval(
        mins => ${-minutesAgo}, secs => (n - ${bodies.length}) / 1000.0
      ) as shift) as times
    returning id`;
  return rows.map(({ id }) => id).sort();
}

/** The admin has read the channel up to here. */
const readTo = (channel: Channel, messageId: string | undefined) => sql`
  insert into chat_read_positions (conversation_id, user_id, last_read_id)
  select ${channel.id}, id, ${messageId ?? null}
  from users where email = 'admin@example.com'`;

const numbered = (name: string, count: number) =>
  Array.from({ length: count }, (_, index) => `${name} ${index + 1}`);

const messagesIn = (page: Page, { name }: Channel) =>
  page.getByRole("region", { name: `Messages in ${name}` });
const box = (page: Page, { name }: Channel) =>
  page.getByRole("textbox", { name: `Message ${name}` });
const thread = (page: Page) => page.getByRole("region", { name: "Thread" });
/** The row of the channel in the page's own list. */
const rowOf = (page: Page, { name }: Channel) =>
  page
    .getByRole("navigation", { name: "Conversations" })
    .getByRole("link", { name });

/** Sends the failed message again; the id it is stored with, once it shows. */
async function retry(page: Page, list: Locator, text: string) {
  const answered = page.waitForResponse("**/api/chat/send-message");
  await list.getByRole("button", { name: "Retry" }).click();
  const answer = await answered;
  expect(answer.ok(), await answer.text()).toBe(true);
  await expect(storedIn(list, text)).toBeVisible();
  await expect(list.getByRole("button", { name: "Retry" })).toHaveCount(0);
  return ((await answer.json()) as { id: string }).id;
}

/** The ids of all that is stored in the channel. */
async function idsIn({ id }: Channel): Promise<string[]> {
  const rows = await sql<{ id: string }[]>`
    select id from chat_messages where conversation_id = ${id} order by id`;
  return rows.map((row) => row.id);
}

/** The distance from the top of the list to the top of the element. */
async function topIn(list: Locator, element: Locator): Promise<number> {
  const [outer, inner] = [
    await list.boundingBox(),
    await element.boundingBox(),
  ];
  if (!outer || !inner) throw new Error("not on screen");
  return inner.y - outer.y;
}

const fromEnd = (list: Locator) =>
  list.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight);

const PICTURE_PX = 320;
const picture = () => `![Chart](/api/issues/attachments/${randomUUID()})`;
const showPicture = (route: Route) =>
  route.fulfill({
    contentType: "image/svg+xml",
    body: `<svg xmlns="http://www.w3.org/2000/svg" width="600" height="${PICTURE_PX}"><rect width="600" height="${PICTURE_PX}" fill="teal"/></svg>`,
  });

/** A lazy picture is asked for only near the screen: this one is anyway. */
const request = (image: Locator) =>
  image.evaluate((element: HTMLImageElement) => {
    element.loading = "eager";
  });
const hasArrived = (image: Locator) =>
  expect
    .poll(async () => (await image.boundingBox())?.height)
    .toBeGreaterThanOrEqual(PICTURE_PX);

/** Holds the picture in `list` back until `arrive`. */
async function latePicture(page: Page, list: Locator) {
  const late = gate();
  await page.route("**/api/issues/attachments/*", async (route) => {
    await late.opened;
    await showPicture(route);
  });
  const image = list.getByRole("img", { name: "Chart" });
  return async function arrive() {
    await request(image);
    expect((await image.boundingBox())?.height).toBeLessThan(PICTURE_PX);
    late.open();
    await hasArrived(image);
  };
}

/** The ids the page marks the channel read up to. */
function watchMarks(page: Page): string[] {
  const marks: string[] = [];
  page.on("request", (request) => {
    if (request.url().endsWith("/api/chat/mark-read")) {
      marks.push(request.postDataJSON().messageId);
    }
  });
  return marks;
}

/** The last message that is on screen to its end. */
const lastOnScreen = (list: Locator) =>
  list.evaluate((el) => {
    const { bottom } = el.getBoundingClientRect();
    const rows = [...el.querySelectorAll<HTMLElement>("[data-message-id]")];
    // The app counts what is cut off by its margin as on screen.
    return rows.findLast((r) => r.getBoundingClientRect().bottom <= bottom + 8)
      ?.dataset.messageId;
  });

test("a message reaches the other person and marks the channel until it is read", async ({
  page,
  browser,
}) => {
  const channel = await addChannel();
  // Dana's mark is about this channel alone, whatever is in the others.
  await sql`
    insert into chat_read_positions (conversation_id, user_id, muted)
    select id, ${dana.id}, true from chat_conversations
    where id <> ${channel.id}
    on conflict (conversation_id, user_id) do update set muted = true`;
  await open(page, channel);
  await as(browser, dana, async (hers) => {
    const connection = gate();
    await hers.route("**/api/notifications/stream", async (route) => {
      await connection.opened;
      await route.continue();
    });
    await hers.goto("/en");
    const chat = hers.getByRole("link", { name: "Chat", exact: true });
    const mark = hers.getByRole("img", { name: "New messages" });
    await expect(chat).toBeVisible();
    // Once connected the page reads its lists again. From then on only the
    // live event can bring the mark.
    const caughtUp = hers.waitForResponse("**/api/chat/list-conversations");
    connection.open();
    await (await caughtUp).finished();
    await expect(mark).toHaveCount(0);

    await write(box(page, channel), "Can we deploy at noon?");
    await expect(mark).not.toHaveCount(0);

    await chat.click();
    await expect(rowOf(hers, channel)).toContainText("Unread");
    await rowOf(hers, channel).click();
    const list = messagesIn(hers, channel);
    await expect(messageIn(list, "Can we deploy at noon?")).toBeVisible();
    await expect(list.getByText("New", { exact: true })).toBeVisible();
    await expect(rowOf(hers, channel)).not.toContainText("Unread");
    await expect(mark).toHaveCount(0);

    await write(box(hers, channel), "Yes, the release is ready");
    await expect(
      messageIn(messagesIn(page, channel), "Yes, the release is ready")
    ).toContainText(DANA);
  });
});

// The stored message takes the place of the pending copy, whichever brings it:
// the answer to the request or the live event. The other one changes nothing.
for (const order of [
  "by the answer alone",
  "the answer first, then the event",
  "the event first, then the answer",
] as const) {
  test(`a sent message shows once at all times, ${order}`, async ({ page }) => {
    const channel = await addChannel();
    const answer = gate();
    if (order === "by the answer alone") {
      await page.route("**/api/notifications/stream", (route) => route.abort());
      await page.goto(`/en${chatHref(channel.id)}`);
    } else if (order === "the answer first, then the event") {
      await page.addInitScript(() => {
        let isHeld = true;
        const released = new Promise<void>((resolve) => {
          window.addEventListener("e2e-release", () => {
            isHeld = false;
            resolve();
          });
        });
        window.EventSource = class extends EventSource {
          constructor(url: string | URL) {
            super(url);
            this.addEventListener("chat", async (event) => {
              if (!isHeld) return;
              event.stopImmediatePropagation();
              document.documentElement.dataset.e2eHeld = "";
              await released;
              const { data } = event as MessageEvent<string>;
              this.dispatchEvent(new MessageEvent("chat", { data }));
            });
          }
        };
      });
      await open(page, channel);
    } else {
      await page.route("**/api/chat/send-message", async (route) => {
        const response = await route.fetch();
        await answer.opened;
        await route.fulfill({ response });
      });
      await open(page, channel);
    }
    const list = messagesIn(page, channel);
    const counts = await list.evaluateHandle((el) => {
      const seen: number[] = [];
      new MutationObserver(() => {
        seen.push(
          [...el.querySelectorAll("article")].filter((article) =>
            article.textContent?.includes("Only once")
          ).length
        );
      }).observe(el, { childList: true, subtree: true });
      return seen;
    });
    const answered = page.waitForResponse("**/api/chat/send-message");
    await write(box(page, channel), "Only once");
    await expect(storedIn(list, "Only once")).toBeVisible();
    answer.open();
    await (await answered).finished();
    if (order === "the answer first, then the event") {
      await expect(page.locator("html[data-e2e-held]")).toBeAttached();
      const asked: string[] = [];
      page.on("request", (request) => asked.push(request.url()));
      await page.evaluate(async () => {
        window.dispatchEvent(new Event("e2e-release"));
        await new Promise((resolve) => setTimeout(resolve, 200));
      });
      // The message is there: its event does not ask for it. The pages may be
      // read again by now, as after every connecting.
      expect(asked.filter((url) => url.includes("/get-message?"))).toEqual([]);
    }
    // The next one is sent only after the page has dealt with that answer.
    await write(box(page, channel), "And another");
    await expect(storedIn(list, "And another")).toBeVisible();
    await expect(messageIn(list, "Only once")).toHaveCount(1);
    await expect(storedIn(list, "Only once")).toBeVisible();
    const seen = await counts.jsonValue();
    const shown = seen.slice(seen.findIndex((count) => count > 0));
    expect(new Set(shown)).toEqual(new Set([1]));
  });
}

test("Enter on a line of fences opens a code block, and sends from in it", async ({
  page,
}) => {
  const channel = await addChannel();
  await open(page, channel);
  const text = box(page, channel);
  await text.click();
  await page.keyboard.type("Look:");
  await page.keyboard.press("Shift+Enter");
  await page.keyboard.type("```ts");
  await page.keyboard.press("Enter");
  await expect(text.locator("pre")).toHaveCount(1);
  await page.keyboard.type("const x = 1;");
  await page.keyboard.press("Enter");
  const list = messagesIn(page, channel);
  await expect(storedIn(list, "const x = 1;").locator("pre")).toHaveCount(1);
  await expect(list.getByRole("article")).toHaveCount(1);
});

test("a thread reply reaches who follows it, and nobody else", async ({
  page,
  browser,
}) => {
  const channel = await addChannel();
  await as(browser, dana, async (hers) => {
    const rootId = await send(hers, channel, "Who takes the import?");
    await open(hers, channel);
    await as(browser, eli, async (his) => {
      await open(his, channel);
      await expect(rowOf(his, channel)).not.toContainText("Unread");

      await open(page, channel);
      const root = messageIn(
        messagesIn(page, channel),
        "Who takes the import?"
      );
      await choose(root, "Reply in thread");
      const reply = thread(page).getByRole("textbox", {
        name: "Reply in thread",
      });
      await expect(reply).toBeFocused();
      await write(reply, "I can do it");
      await expect(messageIn(thread(page), "I can do it")).toBeVisible();

      // The count on the first message is for everybody, the number is not.
      for (const other of [hers, his]) {
        await expect(
          messageIn(messagesIn(other, channel), "Who takes the import?")
        ).toContainText("1 reply");
      }
      const waiting = "1 mention or reply waiting";
      await expect(rowOf(hers, channel)).toContainText(waiting);
      await his.reload();
      await expect(rowOf(his, channel)).toBeVisible();
      await expect(rowOf(his, channel)).not.toContainText(/waiting|Unread/);

      await hers.getByRole("link", { name: /^Threads/ }).click();
      await hers
        .getByRole("main")
        .getByRole("link", { name: /Who takes the import\?/ })
        .click();
      await expect(hers).toHaveURL(new RegExp(`t=${rootId}`));
      await expect(messageIn(thread(hers), "I can do it")).toBeVisible();
      await expect(rowOf(hers, channel)).not.toContainText(waiting);
    });
  });
});

test("the result of a deploy is by Menara, links to its run, and is discussed in a thread", async ({
  page,
}) => {
  const channel = await addChannel();
  const { id: environmentId } = only(
    await sql<{ id: string }[]>`
      insert into environments (project_id, name, slug, kind)
      values (${channel.projectId}, 'Production', 'live', 'prod')
      returning id`
  );
  const { id: runId } = only(
    await sql<{ id: string }[]>`
      insert into runs
        (environment_id, description, kind, status, run_at, completed_at)
      values (${environmentId}, 'Deploy acme-backend v1.2.3', 'deploy',
        'failed', now(), now())
      returning id`
  );
  const system = {
    type: "deploy",
    result: "failed",
    rollback: false,
    environment: "Production",
    component: "acme-backend",
    version: "v1.2.3",
    startedBy: { userId: dana.id, name: null },
    runId,
  };
  await sql`
    insert into chat_messages
      (conversation_id, body, nonce, deployment_id, system)
    values (${channel.id}, 'Production · acme-backend · v1.2.3',
      gen_random_uuid(), ${randomUUID()}, ${sql.json(system)})`;

  await open(page, channel);
  const list = messagesIn(page, channel);
  const message = messageIn(list, "Deploy failed");
  await expect(message).toContainText("Menara");
  await expect(message).toContainText("Production · acme-backend · v1.2.3");
  await expect(message).toContainText(`Started by ${DANA}`);
  await expect(message).not.toContainText("Deleted user");

  await choose(message, "Reply in thread");
  await write(thread(page).getByRole("textbox"), "Looking into it");
  await expect(message.getByText(/^1 reply/)).toBeVisible();

  await message.getByRole("link", { name: "View run" }).click();
  await expect(page).toHaveURL(new RegExp(`/live/history/${runId}$`));
  await page.goBack();

  // Arabic: mirrored, and worded in it.
  await page.goto(`/ar${chatHref(channel.id)}`);
  await expect(page.getByRole("article").first()).toContainText("فشل النشر");

  await open(page, channel);
  await choose(message, "Delete");
  await page
    .getByRole("alertdialog")
    .getByRole("button", { name: "Delete" })
    .click();
  await expect(message).toHaveCount(0);
  await expect(messageIn(list, "Message deleted")).toContainText("Menara");
});

test("messages made to break the page are plain text, and the others stay", async ({
  page,
}) => {
  const channel = await addChannel();
  const crafted = [
    `Note[^a]\n\n[^a]: ${"- ".repeat(1000)}deep`,
    // Nothing looks at these marks beforehand: the renderer gives up.
    `${"*a ".repeat(3000)}${" a*".repeat(3000)}`,
  ];
  for (const body of ["**Before**", ...crafted, "**After**"]) {
    await sql`
      insert into chat_messages (conversation_id, body, nonce)
      values (${channel.id}, ${body}, gen_random_uuid())`;
  }
  await open(page, channel);
  const list = messagesIn(page, channel);
  await expect(list.getByRole("article")).toHaveCount(4);
  for (const text of ["Before", "After"]) {
    await expect(messageIn(list, text).locator("strong")).toHaveText(text);
  }
  const broken = messageIn(list, "[^a]: - - -");
  await expect(broken).toBeVisible();
  await expect(broken.getByRole("listitem")).toHaveCount(0);
  await write(box(page, channel), "Still here");
  await expect(messageIn(list, "Still here")).toBeVisible();
});

test("a message an agent sent says so beside the time, and in words only", async ({
  page,
}) => {
  const channel = await addChannel();
  const client = "ACME <b>Desk</b>";
  const [, assistant, app] = await store(channel, [
    "Typed by hand",
    "Sent by the Assistant",
    "Sent by an app",
  ]);
  await sql`
    update chat_messages set via = ${sql.json({ channel: "assistant" })}
    where id = ${assistant ?? null}`;
  await sql`
    update chat_messages set via = ${sql.json({ channel: "mcp", client })}
    where id = ${app ?? null}`;
  await open(page, channel);
  const list = messagesIn(page, channel);
  // All three are hers, within a moment: each still has a line of its own.
  await expect(messageIn(list, "Typed by hand")).not.toContainText("via");
  await expect(
    messageIn(list, "Sent by the Assistant").getByText("via Assistant", {
      exact: true,
    })
  ).toBeVisible();
  await expect(
    messageIn(list, "Sent by an app").getByText(`via ${client}`, {
      exact: true,
    })
  ).toBeVisible();
});

test("an edit, a reaction and a deletion show for the other person", async ({
  page,
  browser,
}) => {
  const channel = await addChannel();
  await open(page, channel);
  const mine = messagesIn(page, channel);
  await as(browser, dana, async (hers) => {
    await open(hers, channel);
    const theirs = messagesIn(hers, channel);
    await write(box(page, channel), "The build is raed");

    const own = mine.getByRole("article").first();
    await expect(own).toHaveAttribute("data-message", /./);
    await choose(own, "Edit");
    const editor = mine.getByRole("textbox", { name: "Edit message" });
    await expect(editor).toBeFocused();
    await editor.press("ControlOrMeta+a");
    await editor.pressSequentially("The build is red");
    await editor.press("Enter");
    await expect(editor).toHaveCount(0);
    // Not on the page's body: the keyboard goes on from the message.
    await expect(own).toBeFocused();
    await expect(messageIn(theirs, "The build is red")).toContainText("Edited");

    await choose(theirs.getByRole("article").first(), "Add reaction");
    const picker = hers.locator('[data-slot="emoji-picker"]');
    await picker.getByRole("searchbox").fill("party");
    await picker.getByRole("gridcell", { name: "party popper" }).click();
    await expect(
      own.getByRole("button", { name: `${DANA} reacted with 🎉` })
    ).toBeVisible();

    await choose(own, "Delete");
    await page
      .getByRole("alertdialog")
      .getByRole("button", { name: "Delete" })
      .click();
    for (const list of [mine, theirs]) {
      await expect(list.getByRole("article")).toHaveCount(0);
    }
    await expect(box(page, channel)).toBeFocused();
  });
});

test("a message written offline waits, and Retry sends it once", async ({
  page,
  context,
}) => {
  const channel = await addChannel();
  await open(page, channel);
  const list = messagesIn(page, channel);
  await expect(list.getByText("No messages yet")).toBeVisible();
  await context.setOffline(true);
  await write(box(page, channel), "Written on the train");
  await expect(list.getByRole("alert")).toHaveText("Not sent.");
  await context.setOffline(false);
  const id = await retry(page, list, "Written on the train");
  await expect(messageIn(list, "Written on the train")).toHaveCount(1);
  expect(await idsIn(channel)).toEqual([id]);
  await page.reload();
  await expect(messageIn(list, "Written on the train")).toHaveCount(1);
});

test("a message stored without an answer is not sent twice by Retry", async ({
  page,
}) => {
  const channel = await addChannel();
  // Nor does the live event tell that it is stored.
  await page.route("**/api/notifications/stream", (route) => route.abort());
  await page.goto(`/en${chatHref(channel.id)}`);
  await page.route(
    "**/api/chat/send-message",
    async (route) => {
      await route.fetch();
      await route.abort();
    },
    { times: 1 }
  );
  const list = messagesIn(page, channel);
  await write(box(page, channel), "Stored the first time");
  await expect(list.getByRole("alert")).toHaveText("Not sent.");
  const first = await idsIn(channel);
  expect(first).toHaveLength(1);
  const id = await retry(page, list, "Stored the first time");
  expect([id]).toEqual(first);
  expect(await idsIn(channel)).toEqual(first);
  await page.reload();
  await expect(messageIn(list, "Stored the first time")).toHaveCount(1);
});

test("somebody removed from the project finds the open channel closed", async ({
  page,
  browser,
}) => {
  const channel = await addChannel();
  await store(channel, ["For the project only"]);
  await as(browser, dana, async (hers) => {
    await open(hers, channel);
    await expect(
      messageIn(messagesIn(hers, channel), "For the project only")
    ).toBeVisible();
    const removed = await page.request.post(
      "/api/project-members/remove-project-member",
      { data: { input: { projectId: channel.projectId, userId: dana.id } } }
    );
    expect(await removed.json()).toMatchObject({ success: true });
    const refused = await hers.request.post("/api/chat/send-message", {
      data: { conversationId: channel.id, body: "Hello?", nonce: randomUUID() },
    });
    expect(refused.status()).toBe(404);
    // The page finds out at its next read, a return to the tab for one.
    await hers.evaluate(() =>
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }))
    );
    await expect(
      hers.getByRole("heading", { name: /not found/i })
    ).toBeVisible();
    await expect(hers.getByText("For the project only")).toHaveCount(0);
    await expect(rowOf(hers, channel)).toHaveCount(0);
  });
});

test("ten arrivals leave a reader further up where they are", async ({
  page,
  browser,
}) => {
  const channel = await addChannel();
  const ids = await store(channel, numbered("Line", 40));
  await readTo(channel, ids.at(-1));
  await open(page, channel);
  const list = messagesIn(page, channel);
  await expect(messageIn(list, "Line 40")).toBeInViewport();
  await list.hover();
  await page.mouse.wheel(0, -500);
  await expect.poll(() => fromEnd(list)).toBeGreaterThan(400);

  const first = await list.evaluate((el) => {
    const { top } = el.getBoundingClientRect();
    return [...el.querySelectorAll("article")].find(
      (article) => article.getBoundingClientRect().top >= top
    )?.textContent;
  });
  const place = await follow(messageIn(list, first ?? ""));
  await as(browser, dana, async (hers) => {
    for (const body of numbered("Arrival", 10)) await send(hers, channel, body);
  });
  const toNewest = page.getByRole("button", { name: "10 new messages" });
  await expect(toNewest).toBeVisible();
  expect(await place.stop()).toBeLessThan(STILL_PX);
  await toNewest.click();
  await expect(messageIn(list, "Arrival 10")).toBeInViewport();
});

test("older pages load without a jump, also at the very top", async ({
  page,
  browser,
}) => {
  const channel = await addChannel();
  // Pictures far up make room for themselves only once they are there.
  const bodies = numbered("Line", 160).map((body, index) =>
    index % 20 === 5 ? `${body}\n\n${picture()}` : body
  );
  const ids = await store(channel, bodies);
  await readTo(channel, ids.at(-1));
  await page.route("**/api/issues/attachments/*", showPicture);
  await open(page, channel);
  const list = messagesIn(page, channel);
  await expect(messageIn(list, "Line 160")).toBeInViewport();

  // Where to scroll to, a line on screen there, and the nearest picture above.
  for (const [top, shown, pictured] of [
    [200, 118, 106],
    [0, 63, 46],
  ] as const) {
    const answer = gate();
    await page.route(
      "**/api/chat/get-messages?*before=*",
      async (route) => {
        await answer.opened;
        await route.continue();
      },
      { times: 1 }
    );
    const asked = page.waitForRequest("**/api/chat/get-messages?*before=*");
    await list.evaluate((el, to) => {
      el.scrollTop = to;
    }, top);
    await asked;
    const reading = messageIn(list, new RegExp(`Line ${shown}$`));
    await expect(reading).toBeInViewport();
    const place = await follow(reading);
    // Somebody writes while the page loads: it shows along with the page.
    const meanwhile = `Written at ${top}`;
    const told = page.waitForResponse("**/api/chat/list-conversations");
    await as(browser, dana, async (hers) => {
      await send(hers, channel, meanwhile);
    });
    await told;
    answer.open();
    const image = messageIn(list, `Line ${pictured}`).getByRole("img", {
      name: "Chart",
    });
    await request(image);
    await hasArrived(image);
    await expect(storedIn(list, meanwhile)).toBeAttached();
    expect(await place.stop()).toBeLessThan(STILL_PX);
  }
});

test("a linked message stays where it landed when a picture above it loads", async ({
  page,
}) => {
  const channel = await addChannel();
  const ids = await store(channel, [
    ...numbered("Before", 60),
    picture(),
    "The linked one",
    // Highlighted a moment after it shows, which changes the list as well.
    "```ts\nconst total = 1;\nconst count = 2;\n```",
    ...numbered("After", 60),
  ]);
  const list = messagesIn(page, channel);
  const arrive = await latePicture(page, list);
  await open(page, channel, { messageId: ids[61] });
  const linked = messageIn(list, "The linked one");
  await expect(linked).toHaveAttribute("data-highlighted", "");
  const place = await follow(linked);
  await arrive();
  expect(await place.stop()).toBeLessThan(STILL_PX);
  await expect(linked).toBeInViewport();
});

test("a reader inside a long message stays there when its picture loads", async ({
  page,
}) => {
  const channel = await addChannel();
  const paragraphs = numbered("Paragraph", 30).map(
    (name) =>
      `${name}: ${"the totals are compared with the old ones ".repeat(6)}`
  );
  const ids = await store(channel, [
    [picture(), ...paragraphs].join("\n\n"),
    "The end",
  ]);
  await readTo(channel, ids.at(-1));
  const list = messagesIn(page, channel);
  const arrive = await latePicture(page, list);
  await open(page, channel);
  await expect(messageIn(list, "The end")).toBeInViewport();
  await list.evaluate((el) => {
    el.scrollTop = el.scrollHeight / 2;
  });
  const reading = await list.evaluate((el) => {
    const { top } = el.getBoundingClientRect();
    return [...el.querySelectorAll("p")].find(
      (p) => p.getBoundingClientRect().top >= top
    )?.textContent;
  });
  const place = await follow(list.getByText(reading ?? "", { exact: true }));
  await arrive();
  expect(await place.stop()).toBeLessThan(STILL_PX);
});

/** The list stands at the first of the 150 missed, and marks only what shows. */
async function expectFirstMissed(list: Locator, marks: string[]) {
  const first = list.locator("[data-first-unread]");
  await expect(first).toContainText("New", { timeout: 15_000 });
  await expect(messageIn(first, /Missed 1$/)).toBeInViewport();
  expect(await topIn(list, first)).toBeLessThan(100);
  // What is on screen is marked, and nothing below it.
  const shown = await lastOnScreen(list);
  await expect.poll(() => marks.at(-1)).toBe(shown);
  await expect(messageIn(list, /Missed 150$/)).toHaveCount(0);
}

test("after a dropped connection the list stops at the first missed message", async ({
  page,
}) => {
  const channel = await addChannel();
  const ids = await store(channel, numbered("Line", 30));
  await readTo(channel, ids.at(-1));
  const marks = watchMarks(page);
  await page.addInitScript(() => {
    const streams: EventSource[] = [];
    window.EventSource = class extends EventSource {
      constructor(url: string | URL) {
        super(url);
        streams.push(this);
      }
    };
    // What the browser does when it gives up on a connection.
    window.addEventListener("e2e-drop", () => {
      for (const stream of streams.splice(0)) {
        stream.close();
        stream.dispatchEvent(new Event("error"));
      }
    });
  });
  await open(page, channel);
  const list = messagesIn(page, channel);
  await expect(messageIn(list, "Line 30")).toBeInViewport();

  await page.evaluate(() => window.dispatchEvent(new Event("e2e-drop")));
  // More than one request brings.
  await store(channel, numbered("Missed", 150), { minutesAgo: 0 });
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
  await expectFirstMissed(list, marks);
});

test("after a stream that ended, which the browser reopens, likewise", async ({
  page,
}) => {
  const channel = await addChannel();
  const ids = await store(channel, numbered("Line", 30));
  await readTo(channel, ids.at(-1));
  const marks = watchMarks(page);
  const ending = gate();
  const reopening = gate();
  let connections = 0;
  await page.route("**/api/notifications/stream", async (route) => {
    connections += 1;
    if (connections === 1) {
      await ending.opened;
      await route.fulfill({ contentType: "text/event-stream", body: "" });
    } else {
      await reopening.opened;
      await route.continue();
    }
  });
  await page.goto(`/en${chatHref(channel.id)}`);
  const list = messagesIn(page, channel);
  await expect(messageIn(list, "Line 30")).toBeInViewport();

  // The first connection has the page read the channel again as well.
  const caughtUp = page.waitForResponse("**/api/chat/get-messages?*");
  ending.open();
  await (await caughtUp).finished();
  await store(channel, numbered("Missed", 150), { minutesAgo: 0 });
  reopening.open();
  await expectFirstMissed(list, marks);
  expect(connections).toBe(2);
});

test("what came while the tab was hidden gets the New line", async ({
  page,
  browser,
}) => {
  const channel = await addChannel();
  const ids = await store(channel, numbered("Line", 30));
  await readTo(channel, ids.at(-1));
  await open(page, channel);
  const list = messagesIn(page, channel);
  await expect(messageIn(list, "Line 30")).toBeInViewport();
  // A headless tab is never hidden by itself.
  const turn = (state: "hidden" | "visible") =>
    page.evaluate((value) => {
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => value,
      });
      document.dispatchEvent(new Event("visibilitychange", { bubbles: true }));
    }, state);
  await turn("hidden");
  await as(browser, dana, async (hers) => {
    for (const body of numbered("Meanwhile", 3)) {
      await send(hers, channel, body);
    }
  });
  await turn("visible");
  await expect(list.locator("[data-first-unread]")).toContainText(
    /New.*Meanwhile 1/
  );
  await expect(messageIn(list, "Meanwhile 3")).toBeVisible();
});

test("a phone shows one pane at a time, and reads nothing behind a thread", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 743 });
  const channel = await addChannel();
  const ids = await store(channel, numbered("Line", 60));
  await readTo(channel, ids[19]);
  const rootId = ids[19] ?? "";
  await store(channel, ["A reply"], { rootId, minutesAgo: 1 });
  await sql`
    insert into chat_thread_follows (root_id, user_id)
    select ${rootId}, id from users where email = 'admin@example.com'`;
  const marks = watchMarks(page);

  const threadRead = page.waitForResponse("**/api/chat/mark-thread-read");
  await open(page, channel, { threadId: rootId });
  const list = messagesIn(page, channel);
  await expect(messageIn(thread(page), "A reply")).toBeVisible();
  await expect(list).toBeHidden();
  const loaded = page.getByRole("region", {
    name: `Messages in ${channel.name}`,
    includeHidden: true,
  });
  await expect(loaded.locator("[data-first-unread]")).toBeAttached();
  // The thread is marked, so by now the channel would be as well.
  await threadRead;
  expect(marks).toEqual([]);

  await page.getByRole("button", { name: `Back to ${channel.name}` }).click();
  await expect(list).toBeVisible();
  await expect(thread(page)).toHaveCount(0);
  const first = list.locator("[data-first-unread]");
  await expect(messageIn(first, "Line 21")).toBeInViewport();
  expect(await topIn(list, first)).toBeLessThan(100);
  // The first mark is for what is on screen now.
  const shown = await lastOnScreen(list);
  await expect.poll(() => marks[0]).toBe(shown);

  await page.getByRole("button", { name: "Back to conversations" }).click();
  await expect(list).toBeHidden();
  await expect(rowOf(page, channel)).toBeVisible();
});

test("Arabic: mirrored, and messages come and go", async ({
  page,
  browser,
}) => {
  const channel = await addChannel();
  const stream = page.waitForResponse("**/api/notifications/stream");
  await page.goto(`/ar${chatHref(channel.id)}`);
  await stream;
  const list = page.getByRole("region").filter({ has: page.locator("ol") });
  await expect(list).toHaveCSS("direction", "rtl");
  await as(browser, dana, async (hers) => {
    await send(hers, channel, "مرحبا، الإصدار 2.4 جاهز");
    await expect(messageIn(list, "مرحبا، الإصدار 2.4 جاهز")).toBeVisible();
    await write(
      page.locator("[data-slot=chat-composer]").getByRole("textbox"),
      "شكرا"
    );
    await open(hers, channel);
    await expect(messageIn(messagesIn(hers, channel), "شكرا")).toBeVisible();
  });
  const channels = page.locator(`#main-content a[href*="${channel.id}"]`);
  const [nav, messages] = [
    await channels.first().boundingBox(),
    await list.boundingBox(),
  ];
  expect(nav?.x).toBeGreaterThan(messages?.x ?? Number.NaN);
  await expectSideBySide(page);
});

test("the menu copies a link, which opens at the old message", async ({
  page,
}) => {
  const channel = await addChannel();
  const ids = await store(channel, numbered("Line", 130));
  await readTo(channel, ids.at(-1));
  await page.addInitScript(() => {
    // Reading the clipboard takes a permission only Chromium can be given.
    navigator.clipboard.writeText = async (text) => {
      document.documentElement.dataset.copied = text;
    };
  });
  await open(page, channel, { messageId: ids[4] });
  const list = messagesIn(page, channel);
  const old = messageIn(list, /Line 5$/);
  await expect(old).toBeInViewport();
  await old.getByText("Line 5", { exact: true }).click({ button: "right" });
  await page.getByRole("menuitem", { name: "Copy link to message" }).click();
  await expect(page.locator("html")).toHaveAttribute(
    "data-copied",
    new URL(`/en${chatHref(channel.id, { messageId: ids[4] })}`, page.url())
      .href
  );

  await page.goto(`/en${chatHref(channel.id)}`);
  await expect(messageIn(list, /Line 130$/)).toBeInViewport();
  await expect(old).toHaveCount(0);
  await page.goto(`/en${chatHref(channel.id, { messageId: ids[4] })}`);
  await expect(old).toBeInViewport();
  await expect(old).toHaveAttribute("data-highlighted", "");
  // Read on from there, down to the end.
  await page.getByRole("button", { name: "Go to newest" }).click();
  await expect(messageIn(list, /Line 130$/)).toBeInViewport();
});
