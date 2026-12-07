// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as dialogProvider from "@/components/dialog-provider";
import { DialogProvider } from "@/components/dialog-provider";
import messages from "../messages/en.json";

// The escrowed-variables confirm is asked after the first delete attempt is
// refused. It runs through the REAL dialog provider: a confirm opened from
// inside an async transition never shows, and a mocked provider cannot tell.

const api = vi.hoisted(() => ({ removeProject: vi.fn() }));
// useTransition is wrapped to know when an async transition callback is still
// running: a dialog opened then is the held-back kind.
const transition = vi.hoisted(() => ({
  running: 0,
  confirmedInside: [] as boolean[],
}));
vi.mock("react", async (importOriginal) => {
  const react = await importOriginal<typeof import("react")>();
  return {
    ...react,
    useTransition: () => {
      const [pending, start] = react.useTransition();
      const wrapped = (action: () => Promise<void> | void) =>
        start(async () => {
          transition.running += 1;
          try {
            await action();
          } finally {
            transition.running -= 1;
          }
        });
      return [pending, wrapped] as const;
    },
  };
});
const push = vi.hoisted(() => vi.fn());
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/i18n/navigation", () => {
  const router = { push, replace: vi.fn(), back: vi.fn(), refresh: vi.fn() };
  return { useRouter: () => router };
});
vi.mock("@/web/api/project-catalog", () => ({
  removeProject: api.removeProject,
}));
vi.mock("@/web/api/session", () => ({ useMe: () => ({ orgRole: "admin" }) }));

import { DeleteProjectCard } from "../web/routes/$locale/_app/-components/project/delete-project-card";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root | undefined;
let container: HTMLDivElement | undefined;
afterEach(async () => {
  await act(async () => root?.unmount());
  container?.remove();
  vi.clearAllMocks();
  transition.confirmedInside = [];
});

const flush = () => act(async () => {});
const text = () => document.body.textContent ?? "";
const button = (label: string) =>
  [...document.body.querySelectorAll("button")].find(
    (b) => b.textContent?.trim() === label
  ) as HTMLButtonElement;

async function typeValue(input: HTMLInputElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(
    HTMLInputElement.prototype,
    "value"
  )?.set;
  await act(async () => {
    set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function startDelete() {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root?.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <DialogProvider>
          <DeleteProjectCard
            project={{ id: "p1", name: "ACME" }}
            environmentCount={2}
          />
        </DialogProvider>
      </IntlProvider>
    );
  });
  await act(async () => button("Delete project").click());
  await flush();
  await typeValue(
    document.body.querySelector(
      "#dialog-confirm-typing-input"
    ) as HTMLInputElement,
    "ACME"
  );
  // The typing dialog's confirm button reads "Delete" too.
  await act(async () => button("Delete").click());
  await flush();
}

describe("DeleteProjectCard escrowed confirm", () => {
  it("asks the escrowed confirm outside any async transition", async () => {
    const real = dialogProvider.useDialog;
    const spy = vi.spyOn(dialogProvider, "useDialog").mockImplementation(() => {
      const dialog = real();
      return {
        ...dialog,
        confirm: (options) => {
          transition.confirmedInside.push(transition.running > 0);
          return dialog.confirm(options);
        },
      };
    });
    api.removeProject.mockResolvedValueOnce({ success: false, escrowed: true });
    await startDelete();
    spy.mockRestore();
    expect(transition.confirmedInside).toEqual([false]);
  });

  it("opens the second confirm after the first attempt is refused, and deletes on yes", async () => {
    api.removeProject
      .mockResolvedValueOnce({ success: false, escrowed: true })
      .mockResolvedValueOnce({ success: true });
    await startDelete();

    expect(text()).toContain("Delete escrowed variables too?");
    expect(api.removeProject).toHaveBeenCalledTimes(1);

    await act(async () => button("Delete").click());
    await flush();
    expect(api.removeProject).toHaveBeenLastCalledWith("p1", true);
    expect(push).toHaveBeenCalledWith("/projects");
  });

  it("deletes nothing more when the second confirm is declined", async () => {
    api.removeProject.mockResolvedValueOnce({ success: false, escrowed: true });
    await startDelete();
    expect(text()).toContain("Delete escrowed variables too?");

    await act(async () => button("Cancel").click());
    await flush();
    expect(api.removeProject).toHaveBeenCalledTimes(1);
    expect(push).not.toHaveBeenCalled();
  });
});
