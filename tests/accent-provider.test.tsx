// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { describe, expect, it, vi } from "vitest";
import { AccentProvider } from "@/components/accent-provider";
import { ThemeProvider, useTheme } from "@/components/theme-provider";
import messages from "../messages/en.json";

vi.mock("@/web/api/profile", () => ({
  setAccentColor: vi.fn(async () => ({ success: true })),
}));

const ICON = {
  src: "/brand/icon.svg",
  type: "image/svg+xml" as const,
  custom: false,
};

function Switch({ to }: { to: "light" | "dark" }) {
  const { setTheme } = useTheme();
  return (
    <button type="button" onClick={() => setTheme(to)}>
      switch
    </button>
  );
}

function href() {
  return document
    .querySelector<HTMLLinkElement>('link[rel="icon"]')
    ?.getAttribute("href");
}

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("AccentProvider favicon", () => {
  it("follows the resolved app theme and the accent", async () => {
    localStorage.setItem("theme", "light");
    document.head.innerHTML = '<link rel="icon" href="/brand/icon.svg" />';
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={messages}>
          <ThemeProvider>
            <AccentProvider initial="blue" icon={ICON}>
              <Switch to="dark" />
            </AccentProvider>
          </ThemeProvider>
        </IntlProvider>
      );
    });
    expect(href()).toBe("/brand/icon.svg?accent=blue&scheme=light");
    await act(async () => {
      host.querySelector("button")?.click();
    });
    expect(href()).toBe("/brand/icon.svg?accent=blue&scheme=dark");
    await act(async () => root.unmount());
  });
});
