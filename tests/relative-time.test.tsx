// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  RelativeTime,
  useRelativeTimeText,
  useTimeAgoText,
} from "@/components/relative-time";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function Texts({ date }: { date: string }) {
  const relative = useRelativeTimeText();
  const ago = useTimeAgoText();
  return (
    <>
      <RelativeTime date={date} />|{relative(date)}|{ago(date)}
    </>
  );
}

const container = document.createElement("div");
let root: ReturnType<typeof createRoot>;
const show = (date: Date) =>
  act(async () =>
    root.render(
      <IntlProvider locale="en" timeZone="UTC">
        <Texts date={date.toISOString()} />
      </IntlProvider>
    )
  );

beforeEach(() => {
  vi.useFakeTimers({ now: Date.parse("2027-01-04T12:00:00.000Z") });
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
});

it("words what just happened as past, though the clock is a minute behind", async () => {
  await show(new Date(Date.now() - 5 * 60_000));
  expect(container.textContent).toBe(
    "5 minutes ago|5 minutes ago|5 minutes ago"
  );
  await act(() => vi.advanceTimersByTimeAsync(30_000));
  await show(new Date());
  expect(container.textContent?.split("|").at(-1)).toBe("now");
});

it("keeps a date to come in the future elsewhere", async () => {
  await show(new Date(Date.now() + 3 * 24 * 60 * 60_000));
  expect(container.textContent).toBe("in 3 days|in 3 days|now");
});
