// @vitest-environment happy-dom
import * as React from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import messages from "../messages/en.json";

// The chat's code loads with the panel's first opening, not with the shell.
// Each test imports the panel afresh and settles that load itself.

vi.mock("@/i18n/navigation", () => ({
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/projects",
  useSearchParams: () => new URLSearchParams(),
}));

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const t = messages.assistant;
const reload = vi.fn();
let loads: ((error?: Error) => void)[];
let root: ReturnType<typeof createRoot>;
let openPanel: () => void;
let provider: typeof import("@/web/components/assistant/assistant-panel-provider");

/** Stands in for the chat: its box, reported as the real one does. */
function Chat() {
  const { boxReady } = provider.usePanelHost();
  React.useEffect(() => boxReady(), [boxReady]);
  return <textarea id={provider.PANEL_COMPOSER_ID} />;
}
function Page() {
  openPanel = provider.useAssistantPanel().openPanel;
  return <input id="field" />;
}

beforeEach(async () => {
  loads = [];
  sessionStorage.clear();
  window.matchMedia = (() => ({
    matches: true,
    addEventListener: () => {},
    removeEventListener: () => {},
  })) as unknown as typeof window.matchMedia;
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(window.location, "reload").mockImplementation(reload);
  vi.resetModules();
  // A failed factory is not cached, as a failed import need not be.
  vi.doMock("@/web/components/assistant/assistant-panel-chat", async () => {
    await new Promise<void>((resolve, reject) => {
      loads.push((error) => (error ? reject(error) : resolve()));
    });
    return { default: Chat };
  });
  provider = await import(
    "@/web/components/assistant/assistant-panel-provider"
  );
  const { AssistantPanel } = await import(
    "@/web/components/assistant/assistant-panel"
  );
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <IntlProvider locale="en" messages={messages}>
        <provider.AssistantPanelProvider userId="u1" available>
          <Page />
          <AssistantPanel />
        </provider.AssistantPanelProvider>
      </IntlProvider>
    )
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.restoreAllMocks();
});

const box = () => document.getElementById(provider.PANEL_COMPOSER_ID);
const buttonText = (text: string) =>
  [...document.querySelectorAll<HTMLElement>("aside button")].find(
    (b) => b.textContent === text
  );
/** Settles the load asked for last, and lets React show the result. */
async function settle(error?: Error) {
  await vi.waitFor(() => expect(loads.length).toBeGreaterThan(0));
  const done = loads.shift();
  await act(async () => {
    done?.(error);
    await new Promise((r) => setTimeout(r, 20));
  });
}

it("loads nothing until the first opening, then focuses the late box", async () => {
  expect(loads).toHaveLength(0);
  await act(async () => openPanel());
  expect(box()).toBeNull();
  await settle();
  expect(box()).not.toBeNull();
  expect(document.activeElement).toBe(box());
});

it("does not take the focus from what the user went to meanwhile", async () => {
  await act(async () => openPanel());
  const field = document.getElementById("field");
  field?.dispatchEvent(new Event("pointerdown", { bubbles: true }));
  field?.focus();
  await settle();
  expect(box()).not.toBeNull();
  expect(document.activeElement).toBe(field);
});

it("says so when the load fails, loads again on retry, then offers a reload", async () => {
  await act(async () => openPanel());
  await settle(new Error("offline"));
  expect(document.getElementById("field")).not.toBeNull();
  expect(document.querySelector('[role="alert"]')?.textContent).toContain(
    t.chatCrashed
  );
  await act(async () => buttonText(messages.common.tryAgain)?.click());
  await settle(new Error("offline"));
  expect(buttonText(messages.common.tryAgain)).toBeUndefined();
  await act(async () => buttonText(t.reloadPage)?.click());
  expect(reload).toHaveBeenCalledTimes(1);
});

it("shows the chat, focused, once a retry loads it", async () => {
  await act(async () => openPanel());
  await settle(new Error("offline"));
  await act(async () => buttonText(messages.common.tryAgain)?.click());
  await settle();
  expect(document.activeElement).toBe(box());
});
