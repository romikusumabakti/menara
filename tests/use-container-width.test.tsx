// @vitest-environment happy-dom
import { act, useLayoutEffect } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PageContainer } from "@/components/page-container";
import { useContainerMin, useFromMd } from "@/hooks/use-container-width";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const OriginalMatchMedia = window.matchMedia;
let viewportRem = 0;
let pageWidth = 0;
let resized: ((entries: { contentRect: { width: number } }[]) => void)[] = [];
let disconnected = 0;
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  resized = [];
  disconnected = 0;
  window.matchMedia = ((query: string) => ({
    matches:
      viewportRem >= Number(/min-width: ([\d.]+)rem/.exec(query)?.[1] ?? "NaN"),
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: (typeof resized)[number]) {
        resized.push(callback);
      }
      observe() {}
      disconnect() {
        disconnected += 1;
      }
    }
  );
  // Only PageContainer's box has a width.
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      const width = "pageContainer" in this.dataset ? pageWidth : 0;
      return { width } as DOMRect;
    }
  );
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  window.matchMedia = OriginalMatchMedia;
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function Probe() {
  return `${useContainerMin(48)} ${useFromMd()}`;
}

function CommitProbe({ onCommit }: { onCommit: (wide: boolean) => void }) {
  const wide = useContainerMin(48);
  useLayoutEffect(() => onCommit(wide));
  return String(wide);
}

function render(inShell: boolean) {
  act(() =>
    root.render(
      inShell ? (
        <PageContainer>
          <Probe />
        </PageContainer>
      ) : (
        <Probe />
      )
    )
  );
}

function resizePage(width: number) {
  pageWidth = width;
  act(() => {
    for (const callback of resized) callback([{ contentRect: { width } }]);
  });
}

it("measures the page, not the window, and follows its resizes", () => {
  viewportRem = 96;
  pageWidth = 48 * 16;
  render(true);
  expect(host.textContent).toBe("true true");

  // A docked aside takes room while the window stays as it is.
  resizePage(48 * 16 - 1);
  expect(host.textContent).toBe("false true");
});

it("several hooks share the container's one observer", () => {
  viewportRem = 96;
  pageWidth = 48 * 16;
  act(() =>
    root.render(
      <PageContainer>
        <Probe />
        <Probe />
        <Probe />
      </PageContainer>
    )
  );
  expect(resized).toHaveLength(1);
  resizePage(40 * 16);
  expect(host.textContent).toBe("false true".repeat(3));
  act(() => root.render(null));
  expect(disconnected).toBe(1);
});

it("a page mounted with the container has its real width before the paint", () => {
  // The viewport alone would say yes: a docked aside narrows the page.
  viewportRem = 96;
  pageWidth = 40 * 16;
  const committed: boolean[] = [];
  // Without act: flushSync runs layout effects and their updates, the work
  // React does before it lets the browser paint. Passive effects come later.
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  env.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    flushSync(() =>
      root.render(
        <PageContainer>
          <CommitProbe onCommit={(wide) => void committed.push(wide)} />
        </PageContainer>
      )
    );
    expect(host.textContent).toBe("false");
    expect(committed.at(-1)).toBe(false);
  } finally {
    env.IS_REACT_ACT_ENVIRONMENT = true;
  }
});

it("keeps the md layout off a phone, whose page is as wide as its window", () => {
  viewportRem = 40;
  pageWidth = 40 * 16;
  render(true);
  expect(host.textContent).toBe("false false");
});

it("asks the viewport outside the shell, the open sidebar's width wider", () => {
  viewportRem = 63;
  render(false);
  expect(host.textContent).toBe("false true");
  act(() => root.unmount());
  root = createRoot(host);
  viewportRem = 64;
  render(false);
  expect(host.textContent).toBe("true true");
});
