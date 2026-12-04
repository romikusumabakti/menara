// @vitest-environment happy-dom
// The hook behind the editor's "Discard changes?" prompt: one router blocker
// for navigation, back/forward and tab close, released after a good save.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useUnsavedChangesGuard } from "@/hooks/use-unsaved-changes-guard";
import messages from "../messages/en.json";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
  opts: null as null | {
    shouldBlockFn: () => Promise<boolean>;
    enableBeforeUnload: () => boolean;
  },
  registrations: 0,
  confirm: vi.fn(async (_options: unknown) => false),
  release: null as null | (() => void),
}));

vi.mock("@tanstack/react-router", () => ({
  useBlocker: (opts: typeof h.opts) => {
    // A new blocker per distinct function identity, like the real hook's effect.
    if (h.opts?.shouldBlockFn !== opts?.shouldBlockFn) h.registrations += 1;
    h.opts = opts;
  },
}));
vi.mock("@/components/dialog-provider", () => ({
  // A fresh context value every render, like the real provider.
  useDialog: () => ({ confirm: (o: unknown) => h.confirm(o) }),
}));

function Harness({
  dirty,
  saving = false,
}: {
  dirty: boolean;
  saving?: boolean;
}) {
  h.release = useUnsavedChangesGuard(dirty, saving).release;
  return null;
}

let container: HTMLDivElement;
let root: Root;
const render = (dirty: boolean, saving = false) =>
  act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages}>
        <Harness dirty={dirty} saving={saving} />
      </IntlProvider>
    );
  });

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  h.opts = null;
  h.registrations = 0;
  h.confirm.mockReset();
  h.confirm.mockResolvedValue(false);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe("useUnsavedChangesGuard", () => {
  it("never blocks, and skips the browser prompt, while clean", async () => {
    await render(false);
    expect(await h.opts?.shouldBlockFn()).toBe(false);
    expect(h.opts?.enableBeforeUnload()).toBe(false);
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it("asks with a destructive Leave / Stay dialog while dirty", async () => {
    await render(true);
    expect(await h.opts?.shouldBlockFn()).toBe(true);
    expect(h.confirm).toHaveBeenCalledWith({
      title: "Discard unsaved changes?",
      description: expect.any(String),
      confirmText: "Leave",
      cancelText: "Stay",
      destructive: true,
    });
    expect(h.opts?.enableBeforeUnload()).toBe(true);
  });

  it("lets the navigation through when the user discards", async () => {
    h.confirm.mockResolvedValue(true);
    await render(true);
    expect(await h.opts?.shouldBlockFn()).toBe(false);
  });

  it("keeps one blocker identity across renders and dirty flips", async () => {
    await render(false);
    await render(true);
    await render(false);
    await render(true);
    expect(h.registrations).toBe(1);
  });

  it("stops asking once released after a save", async () => {
    await render(true);
    act(() => h.release?.());
    expect(await h.opts?.shouldBlockFn()).toBe(false);
    expect(h.opts?.enableBeforeUnload()).toBe(false);
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it("blocks without a dialog while a save is in flight", async () => {
    await render(true, true);
    expect(await h.opts?.shouldBlockFn()).toBe(true);
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it("lets the save's own redirect through even while pending", async () => {
    await render(true, true);
    act(() => h.release?.());
    expect(await h.opts?.shouldBlockFn()).toBe(false);
    expect(h.confirm).not.toHaveBeenCalled();
  });

  it("asks normally again after a failed save", async () => {
    await render(true, true);
    await render(true, false);
    expect(await h.opts?.shouldBlockFn()).toBe(true);
    expect(h.confirm).toHaveBeenCalledTimes(1);
  });

  it("shares one dialog between two quick navigations", async () => {
    let answer: (v: boolean) => void = () => {};
    h.confirm.mockReturnValue(new Promise<boolean>((r) => (answer = r)));
    await render(true);
    const first = h.opts?.shouldBlockFn();
    const second = h.opts?.shouldBlockFn();
    answer(true);
    expect(await first).toBe(false);
    expect(await second).toBe(false);
    expect(h.confirm).toHaveBeenCalledTimes(1);
    h.confirm.mockResolvedValue(false);
    expect(await h.opts?.shouldBlockFn()).toBe(true);
    expect(h.confirm).toHaveBeenCalledTimes(2);
  });
});

describe("useUnsavedChangesGuard refocus", () => {
  it("returns focus to the previously focused element on Stay", async () => {
    const btn = document.createElement("button");
    document.body.appendChild(btn);
    btn.focus();
    h.confirm.mockImplementation(async () => {
      (document.activeElement as HTMLElement | null)?.blur();
      return false;
    });
    await render(true);
    expect(await h.opts?.shouldBlockFn()).toBe(true);
    expect(document.activeElement).toBe(btn);
    btn.remove();
  });

  it("does not refocus when the user leaves", async () => {
    const btn = document.createElement("button");
    document.body.appendChild(btn);
    btn.focus();
    h.confirm.mockImplementation(async () => {
      btn.blur();
      return true;
    });
    await render(true);
    expect(await h.opts?.shouldBlockFn()).toBe(false);
    expect(document.activeElement).not.toBe(btn);
    btn.remove();
  });
});
