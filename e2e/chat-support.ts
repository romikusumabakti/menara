import { randomUUID } from "node:crypto";
import {
  type Browser,
  expect,
  type Locator,
  type Page,
} from "@playwright/test";
import { chatHref } from "../lib/nav-path";
import type { signUpUser } from "./support";

// What the specs of team chat share.

export type Person = Awaited<ReturnType<typeof signUpUser>>;
/** A conversation. */
export type Place = { id: string };

/** How far a text may move and still count as staying in place. */
export const STILL_PX = 2;

export function only<T>(rows: readonly T[]): T {
  const [row] = rows;
  if (!row) throw new Error("expected a row");
  return row;
}

/** Runs `use` with a page of that person's own session. */
export async function as(
  browser: Browser,
  person: Person,
  use: (page: Page) => Promise<void>
) {
  const context = await browser.newContext({
    storageState: person.storageState,
  });
  try {
    await use(await context.newPage());
  } finally {
    await context.close();
  }
}

/** Sends through the API with the session of the page; returns the id. */
export async function send(
  page: Page,
  place: Place,
  body: string
): Promise<string> {
  const answer = await page.request.post("/api/chat/send-message", {
    data: { conversationId: place.id, body, nonce: randomUUID() },
  });
  expect(answer.ok(), await answer.text()).toBe(true);
  return ((await answer.json()) as { id: string }).id;
}

/** Opens the conversation, or a place in it, and waits for its live stream. */
export async function open(
  page: Page,
  place: Place,
  at?: Parameters<typeof chatHref>[1]
) {
  const stream = page.waitForResponse("**/api/notifications/stream");
  await page.goto(`/en${chatHref(place.id, at)}`);
  await stream;
}

export const messageIn = (list: Locator, text: string | RegExp) =>
  list.getByRole("article").filter({ hasText: text });

export async function write(field: Locator, text: string) {
  await field.click();
  await field.pressSequentially(text);
  await field.press("Enter");
}

export async function choose(message: Locator, item: string) {
  await message.hover();
  await message.getByRole("button", { name: "Message actions" }).click();
  await message.page().getByRole("menuitem", { name: item }).click();
}

/** The message as stored; its pending copy does not count. */
export const storedIn = (list: Locator, text: string) =>
  list.locator("[data-message]").filter({ hasText: text });

/**
 * Follows where a text is painted, frame by frame; `stop` tells by how much
 * that changed. An intersection observer measures in the frame itself, after
 * the page's resize observers and right before painting. A plain read can
 * fall between a picture coming in and the correction for it, which nobody
 * ever sees.
 */
export async function follow(text: Locator) {
  const tracker = await text.evaluateHandle((element) => {
    const tops: number[] = [];
    let isOn = true;
    const observer = new IntersectionObserver((entries) => {
      for (const entry of entries) tops.push(entry.boundingClientRect.top);
    });
    const frame = () => {
      observer.disconnect();
      if (!isOn) return;
      observer.observe(element);
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    return {
      stop: async () => {
        // What the change just made leads to is part of it.
        await new Promise((resolve) => setTimeout(resolve, 200));
        isOn = false;
        return tops.length > 1
          ? Math.max(...tops) - Math.min(...tops)
          : Number.NaN;
      },
    };
  });
  return { stop: () => tracker.evaluate((started) => started.stop()) };
}

/** Holds requests back until it is called. */
export function gate() {
  let open = () => {};
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}
