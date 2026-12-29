// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";

// The Jira card's stored-attachments line, and the warning before sync stops
// (sync turned off, or the project unlinked) while files are missing. The
// dialogs are the real ones; only the API calls are stand-ins.

const api = vi.hoisted(() => ({
  saveJiraLink: vi.fn(async (_data: unknown) => ({
    success: true as const,
    message: "saved",
  })),
  unlinkJiraProject: vi.fn(async (_projectId: string) => ({
    success: true as const,
    message: "unlinked",
  })),
  syncJiraProjectNow: vi.fn(),
  refreshJiraStatusMap: vi.fn(),
  importJiraHistory: vi.fn(),
}));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/web/api/jira", () => api);

const { DialogProvider } = await import("../components/dialog-provider");
const { JiraLinkCard } = await import("../components/jira-link-card");

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

type Copy = {
  total: number;
  stored: number;
  missing: { issueKey: string; filename: string }[];
  running?: boolean | null;
  lastSyncStatus?: string | null;
};

const t = messages.jiraLink;
const PROJECT = "00000000-0000-7000-8000-000000000001";
const CONNECTION = "00000000-0000-7000-8000-000000000002";
const MISSING_ONE: Copy = {
  total: 1656,
  stored: 1655,
  missing: [{ issueKey: "BETA-7", filename: "recording.mp4" }],
};
const ALL_STORED: Copy = { total: 1656, stored: 1656, missing: [] };
/** What a test's counts leave out: nothing running, the last sync worked. */
const SETTLED = { running: false, lastSyncStatus: "ok" };
const WARNING_ONE =
  "1 attachment is not stored in Menara yet and will stop opening.";

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let reload: ReturnType<typeof vi.fn<() => Promise<Copy>>>;

/** The card with these counts on screen; `fresh` is what a reload answers. */
async function render(
  shown: Copy,
  { enabled = true, fresh = shown }: { enabled?: boolean; fresh?: Copy } = {}
) {
  reload = vi.fn(async () => fresh);
  const connection = {
    id: CONNECTION,
    name: "ACME Jira",
    baseUrl: "https://acme.example.com",
  };
  const link = {
    projectId: PROJECT,
    connectionId: CONNECTION,
    jiraProjectKey: "BETA",
    jqlFilter: null,
    enabled,
    pushEnabled: false,
    statusMap: null,
    lastSyncAt: null,
    lastSyncStatus: "ok",
    lastSyncError: null,
    connection,
  };
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages}>
        <DialogProvider>
          <JiraLinkCard
            projectId={PROJECT}
            connections={[connection] as never}
            link={link as never}
            attachments={{ ...SETTLED, ...shown } as never}
            onReloadAttachments={
              (async () => ({ ...SETTLED, ...(await reload()) })) as never
            }
          />
        </DialogProvider>
      </IntlProvider>
    );
  });
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  vi.clearAllMocks();
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const button = (text: string, within: ParentNode = container) =>
  [...within.querySelectorAll("button")].find((b) => b.textContent === text);
/** Disabled but still focusable, so not the `disabled` attribute. */
const loading = (b: HTMLElement | undefined) =>
  b?.getAttribute("aria-disabled") === "true";
const dialog = () =>
  document.querySelector<HTMLElement>("[role=alertdialog][data-open]");
const syncSwitch = () =>
  container.querySelector<HTMLInputElement>("#jira-link-enabled");

async function click(element: HTMLElement | null | undefined) {
  if (!element) throw new Error("nothing to click");
  await act(async () => element.click());
}
const save = () =>
  act(async () => {
    container
      .querySelector("form")
      ?.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });

describe("stored attachments", () => {
  it("shows '1,655 of 1,656 stored in Menara' and lists the missing file when opened", async () => {
    await render(MISSING_ONE);
    expect(container.textContent).toContain(
      "1,655 of 1,656 attachments stored in Menara"
    );
    expect(container.textContent).not.toContain("recording.mp4");
    await click(button(t.attachmentsMissing));
    const rows = [...container.querySelectorAll("li")].map(
      (row) => row.textContent
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("BETA-7");
    expect(rows[0]).toContain("recording.mp4");
  });

  it("says how many missing files the list leaves out, and nothing at exactly 100", async () => {
    const missing = Array.from({ length: 100 }, (_, n) => ({
      issueKey: "BETA-7",
      filename: `file-${n}.png`,
    }));
    const listed = () =>
      [...container.querySelectorAll("li")].map((row) => row.textContent ?? "");
    await render({ total: 1130, stored: 1000, missing });
    await click(button(t.attachmentsMissing));
    expect(listed().filter((row) => row.includes("BETA-7"))).toHaveLength(100);
    expect(listed().at(-1)).toBe("and 30 more");
    await render({ total: 1100, stored: 1000, missing });
    expect(listed()).toHaveLength(100);
    expect(listed().at(-1)).toContain("file-99.png");
  });

  it("shows no list when everything is stored, and no line when there are no attachments", async () => {
    await render(ALL_STORED);
    expect(container.textContent).toContain(
      "1,656 of 1,656 attachments stored in Menara"
    );
    expect(button(t.attachmentsMissing)).toBeUndefined();
    await render({ total: 0, stored: 0, missing: [] });
    expect(container.textContent).not.toContain("stored in Menara");
    expect(button(t.attachmentsMissing)).toBeUndefined();
  });
});

describe("running work", () => {
  it("says that a sync or copy is running, also before the first file is known", async () => {
    await render({ ...ALL_STORED, running: true });
    expect(container.textContent).toContain(t.syncRunning);
    await render({ total: 0, stored: 0, missing: [], running: true });
    expect(container.textContent).toContain(t.syncRunning);
  });

  it.each([false, null])("says nothing at running %s", async (running) => {
    await render({ ...ALL_STORED, running });
    expect(container.textContent).not.toContain(t.syncRunning);
  });
});

describe("turning sync off", () => {
  it("asks before saving with sync turned off while files are missing, and names the number", async () => {
    await render(MISSING_ONE);
    await click(syncSwitch());
    await save();
    expect(dialog()?.textContent).toContain(t.disableTitle);
    expect(dialog()?.textContent).toContain(WARNING_ONE);
    expect(api.saveJiraLink).not.toHaveBeenCalled();
    await click(button(t.save, dialog() as HTMLElement));
    expect(api.saveJiraLink).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ enabled: false })
    );
  });

  it("saves nothing when that dialog is canceled, and keeps the switch off", async () => {
    await render(MISSING_ONE);
    await click(syncSwitch());
    await save();
    await click(button(messages.common.cancel, dialog() as HTMLElement));
    expect(dialog()).toBeNull();
    expect(api.saveJiraLink).not.toHaveBeenCalled();
    expect(syncSwitch()?.checked).toBe(false);
    expect(loading(button(t.save))).toBe(false);
  });

  it("shows Save as disabled while saving", async () => {
    await render(ALL_STORED);
    const saving = Promise.withResolvers<{ success: true; message: string }>();
    api.saveJiraLink.mockReturnValueOnce(saving.promise);
    await save();
    expect(loading(button(t.save))).toBe(true);
    await act(async () => saving.resolve({ success: true, message: "saved" }));
    expect(loading(button(t.save))).toBe(false);
  });

  it("asks once when Save is clicked again while the counts are read", async () => {
    await render(MISSING_ONE);
    await click(syncSwitch());
    const counts = Promise.withResolvers<Copy>();
    reload.mockReturnValue(counts.promise);
    await click(button(t.save));
    expect(loading(button(t.save))).toBe(true);
    await click(button(t.save));
    await click(button(t.unlink));
    expect(reload).toHaveBeenCalledOnce();
    await act(async () => counts.resolve(MISSING_ONE));
    expect(dialog()?.textContent).toContain(t.disableTitle);
  });

  it("does not ask when nothing is missing or sync was already off", async () => {
    await render(ALL_STORED);
    await click(syncSwitch());
    await save();
    expect(dialog()).toBeNull();
    expect(api.saveJiraLink).toHaveBeenCalledOnce();

    act(() => root.unmount());
    root = createRoot(container);
    await render(MISSING_ONE, { enabled: false });
    await save();
    expect(dialog()).toBeNull();
    expect(api.saveJiraLink).toHaveBeenCalledTimes(2);
  });

  it("does not ask while sync stays on", async () => {
    await render(MISSING_ONE);
    await save();
    expect(dialog()).toBeNull();
    expect(api.saveJiraLink).toHaveBeenCalledOnce();
  });

  it("decides on the counts of that moment, not the ones on screen", async () => {
    await render(ALL_STORED, {
      fresh: { ...MISSING_ONE, stored: 1650 },
    });
    await click(syncSwitch());
    await save();
    expect(dialog()?.textContent).toContain("6 attachments are not stored");
  });

  it.each([
    ["a sync or copy is running", { running: true }, t.runningWarning],
    ["the last sync failed", { lastSyncStatus: "failed" }, t.lastSyncWarning],
    [
      "the last sync was partial",
      { lastSyncStatus: "partial" },
      t.lastSyncWarning,
    ],
    ["it never synced", { lastSyncStatus: null }, t.lastSyncWarning],
    ["the queue cannot be read", { running: null }, t.uncheckedWarning],
  ])(
    "asks with all files stored when %s, and says why",
    async (_what, over, why) => {
      await render(ALL_STORED, { fresh: { ...ALL_STORED, ...over } });
      await click(syncSwitch());
      await save();
      expect(dialog()?.textContent).toContain(t.disableTitle);
      expect(dialog()?.textContent).toContain(why);
      expect(dialog()?.textContent).not.toContain("will stop opening");
      expect(api.saveJiraLink).not.toHaveBeenCalled();
    }
  );

  it("asks with all files stored when the counts cannot be reloaded", async () => {
    await render(ALL_STORED);
    reload.mockRejectedValue(new Error("offline"));
    await click(syncSwitch());
    await save();
    expect(dialog()?.textContent).toContain(t.uncheckedWarning);
    expect(api.saveJiraLink).not.toHaveBeenCalled();
  });

  it("uses the last known counts when they cannot be reloaded", async () => {
    await render(MISSING_ONE);
    reload.mockRejectedValue(new Error("offline"));
    await click(syncSwitch());
    await save();
    expect(dialog()?.textContent).toContain(WARNING_ONE);
    expect(dialog()?.textContent).toContain(t.uncheckedWarning);
    await click(button(t.save, dialog() as HTMLElement));
    expect(api.saveJiraLink).toHaveBeenCalledOnce();
  });
});

describe("unlinking", () => {
  it("names the number in the unlink dialog when files are missing", async () => {
    await render(MISSING_ONE);
    await click(button(t.unlink));
    expect(dialog()?.textContent).toContain(t.unlinkDescription);
    expect(dialog()?.textContent).toContain(WARNING_ONE);
    await click(button(t.unlink, dialog() as HTMLElement));
    expect(api.unlinkJiraProject).toHaveBeenCalledExactlyOnceWith(PROJECT);
  });

  it("asks once when Unlink is clicked again while the counts are read", async () => {
    await render(MISSING_ONE);
    const counts = Promise.withResolvers<Copy>();
    reload.mockReturnValue(counts.promise);
    await click(button(t.unlink));
    expect(loading(button(t.unlink))).toBe(true);
    expect(loading(button(t.save))).toBe(true);
    await click(button(t.unlink));
    await click(button(t.save));
    expect(reload).toHaveBeenCalledOnce();
    expect(api.saveJiraLink).not.toHaveBeenCalled();
    await act(async () => counts.resolve(MISSING_ONE));
    await click(button(messages.common.cancel, dialog() as HTMLElement));
    expect(dialog()).toBeNull();
    expect(api.unlinkJiraProject).not.toHaveBeenCalled();
    expect(loading(button(t.unlink))).toBe(false);
    expect(loading(button(t.save))).toBe(false);
  });

  it("asks as before when everything is stored", async () => {
    await render(ALL_STORED);
    await click(button(t.unlink));
    expect(
      dialog()?.querySelector("[data-slot=alert-dialog-description]")
        ?.textContent
    ).toBe(t.unlinkDescription);
  });

  it("says in the unlink dialog that work is running and the last sync failed", async () => {
    await render(ALL_STORED, {
      fresh: { ...ALL_STORED, running: true, lastSyncStatus: "failed" },
    });
    await click(button(t.unlink));
    expect(dialog()?.textContent).toContain(t.runningWarning);
    expect(dialog()?.textContent).toContain(t.lastSyncWarning);
    expect(api.unlinkJiraProject).not.toHaveBeenCalled();
  });
});
