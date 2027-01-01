// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";

// What the pages tell the assistant they show. Its label must be one the
// server accepts for this user, worded as the server words it.

// It reads its own data (tests/chat-discuss.test.tsx).
vi.mock("@/web/components/chat/discuss-in-chat", () => ({
  DiscussInChatButton: () => null,
  useDiscussInChat: () => null,
}));
vi.mock("@/i18n/navigation", () => ({
  Link: () => null,
}));
vi.mock("@/components/live-run-panel", () => ({ LiveRunPanel: () => null }));

import { getRunQuery } from "@/web/api/runs";
import { PageAnnounceContext } from "@/web/components/assistant/page-subject";
import { logsSubject } from "@/web/routes/$locale/_app/-components/env/logs-subject";
import { RunPage } from "@/web/routes/$locale/_app/-components/env/run-page";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

describe("a service's logs", () => {
  const environment = (dbKind: string | null) => ({
    id: "e1",
    projectId: "p1",
    services: [
      { role: "db", dbKind },
      { role: "backend", dbKind: null },
    ],
  });

  it("are named by the environment and the role", () => {
    expect(logsSubject(environment("container"), "db")).toEqual({
      subject: { kind: "serviceLogs", environmentId: "e1", role: "db" },
      label: "db",
      projectId: "p1",
      environmentId: "e1",
    });
  });

  it("are not, for a database on a shared host; its other services are", () => {
    expect(logsSubject(environment("shared"), "db")).toBeNull();
    expect(logsSubject(environment("shared"), "backend")?.label).toBe(
      "backend"
    );
  });

  it("are not, for a service the environment does not have", () => {
    expect(logsSubject(environment(null), "frontend")).toBeNull();
  });
});

describe("a run", () => {
  let root: ReturnType<typeof createRoot>;
  afterEach(() => act(async () => root.unmount()));

  const announcedFor = async (run: object) => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity } },
    });
    queryClient.setQueryData(getRunQuery("r1").queryKey, {
      id: "r1",
      environmentId: "e1",
      description: "Something ran",
      status: "success",
      runAt: "2026-11-16T01:00:00Z",
      completedAt: "2026-11-16T01:01:00Z",
      user: null,
      autoUser: null,
      triggeredBy: null,
      backupFile: null,
      errorCode: null,
      errorMessage: null,
      errorParams: null,
      ...run,
    } as never);
    queryClient.setQueryData(
      ["environments", "listEnvironments", []],
      [{ id: "e1", projectId: "p1" }]
    );
    const announceSubject = vi.fn(() => () => {});
    root = createRoot(document.createElement("div"));
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <IntlProvider locale="en" messages={messages} timeZone="UTC">
            <PageAnnounceContext
              value={{ announceSubject, announcePlace: () => () => {} }}
            >
              <RunPage runId="r1" envPath="/ACME/dev" />
            </PageAnnounceContext>
          </IntlProvider>
        </QueryClientProvider>
      )
    );
    expect(announceSubject).toHaveBeenCalledTimes(1);
    return announceSubject.mock.calls[0]?.at(0);
  };
  const base = {
    subject: { kind: "run", runId: "r1" },
    projectId: "p1",
    environmentId: "e1",
  };

  it("is named by its tag for a deploy", async () => {
    expect(await announcedFor({ kind: "deploy", tag: "1.4.0" })).toEqual({
      ...base,
      label: "1.4.0",
      runKind: "deploy",
    });
  });

  it("is named by its kind otherwise, or not at all", async () => {
    expect(await announcedFor({ kind: "backup", tag: null })).toEqual({
      ...base,
      label: "",
      runKind: "backup",
    });
    expect(await announcedFor({ kind: null, tag: null })).toEqual({
      ...base,
      label: "",
    });
  });
});
