// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useContainerMin, useFromMd } from "@/hooks/use-container-width";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const OriginalMatchMedia = window.matchMedia;
let viewportRem = 0;
let pageWidth = 0;
let resized: (() => void)[] = [];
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
      constructor(callback: () => void) {
        resized.push(callback);
      }
      observe() {}
      disconnect() {
        disconnected += 1;
      }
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
  vi.unstubAllGlobals();
});

function Probe() {
  return `${useContainerMin(48)} ${useFromMd()}`;
}

function render(inShell: boolean) {
  if (inShell) {
    host.setAttribute("data-page-container", "");
    host.getBoundingClientRect = () => ({ width: pageWidth }) as DOMRect;
  }
  act(() => root.render(<Probe />));
}

it("measures the page, not the window, and follows its resizes", () => {
  viewportRem = 96;
  pageWidth = 48 * 16;
  render(true);
  expect(host.textContent).toBe("true true");

  // A docked aside takes room while the window stays as it is.
  pageWidth = 48 * 16 - 1;
  act(() => {
    for (const callback of resized) callback();
  });
  expect(host.textContent).toBe("false true");

  act(() => root.render(null));
  expect(disconnected).toBe(resized.length);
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
