// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useActiveTabInView } from "@/hooks/use-active-tab-in-view";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let tabWidth = 100;
const STRIP = 250;
let resized: (() => void)[] = [];
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function Strip({ active, tabs }: { active: number; tabs: number }) {
  const ref = useActiveTabInView<HTMLDivElement>(String(active));
  return (
    <div ref={ref} data-strip>
      <div role="tablist">
        {Array.from({ length: tabs }, (_, i) => `tab-${i}`).map((id, i) => (
          <button
            key={id}
            type="button"
            role="tab"
            aria-selected={i === active}
            data-index={i}
          />
        ))}
      </div>
    </div>
  );
}

const strip = () => host.querySelector<HTMLElement>("[data-strip]");
const show = (active: number, tabs = 5) =>
  act(async () => root.render(<Strip active={active} tabs={tabs} />));
// The browser reports a size on the first observe and on every change.
const resize = () => {
  for (const callback of resized) callback();
};

beforeEach(() => {
  tabWidth = 100;
  resized = [];
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: () => void) {}
      observe() {
        if (!resized.includes(this.callback)) resized.push(this.callback);
      }
      disconnect() {
        resized = resized.filter((callback) => callback !== this.callback);
      }
    }
  );
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return this.dataset.index === undefined
        ? new DOMRect(0, 0, STRIP, 36)
        : new DOMRect(
            Number(this.dataset.index) * tabWidth - (strip()?.scrollLeft ?? 0),
            0,
            tabWidth,
            36
          );
    }
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("leaves the strip alone when the active tab is visible", async () => {
  await show(1);
  resize();
  expect(strip()?.scrollLeft).toBe(0);
});

it("opens with a hidden active tab scrolled in, and back again", async () => {
  await show(4);
  resize();
  expect(strip()?.scrollLeft).toBe(250);
  await show(0);
  resize();
  expect(strip()?.scrollLeft).toBe(0);
});

it("shows an active tab that joins the strip later", async () => {
  await show(4, 4);
  resize();
  expect(strip()?.scrollLeft).toBe(0);
  await show(4, 5);
  resize();
  expect(strip()?.scrollLeft).toBe(250);
});

it("follows the tab when the web font widens the list", async () => {
  await show(4);
  resize();
  tabWidth = 110;
  resize();
  expect(strip()?.scrollLeft).toBe(300);
});

it("never scrolls the page", async () => {
  const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
  await show(4);
  resize();
  expect(strip()?.scrollLeft).toBe(250);
  expect(scroll).not.toHaveBeenCalled();
});
