// @vitest-environment happy-dom
import { act, Suspense } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { expect, it, vi } from "vitest";

vi.mock("@/i18n/navigation", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  Link: ({ href, children }: { href: string; children?: React.ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import {
  IssueCardBody,
  IssueCardContent,
} from "@/components/issues/issue-key-link";
import type { IssueCard } from "@/lib/types";
import messages from "../messages/en.json";

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("shows the issue's key, title, project, status, priority and assignee", async () => {
  const card: IssueCard = {
    key: "ACME-12",
    title: "Iuran report empty",
    status: "in_progress",
    type: "bug",
    priority: "urgent",
    projectName: "Acme Membership",
    assignee: { id: "u2", name: "Sari Example", image: null },
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <Suspense fallback="loading">
          <IssueCardBody promise={Promise.resolve(card)} />
        </Suspense>
      </IntlProvider>
    );
  });
  const text = container.textContent ?? "";
  for (const part of [
    "ACME-12",
    "Iuran report empty",
    "Acme Membership",
    "In progress",
    "Urgent",
    "Sari Example",
  ])
    expect(text).toContain(part);
  act(() => root.unmount());
  container.remove();
});

it("a card that fails to load (hidden or missing issue) offers the link instead of an empty box", async () => {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const failed = Promise.reject(new Error("issue card 404"));
  failed.catch(() => {});
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages} timeZone="UTC">
        <IssueCardContent issueKey="BETA-99" promise={failed} />
      </IntlProvider>
    );
  });
  const link = container.querySelector("a[href='/issues/key/BETA-99']");
  expect(link?.textContent).toContain("BETA-99");
  expect(link?.textContent).toContain(messages.issues.openIssue);
  act(() => root.unmount());
  container.remove();
});
