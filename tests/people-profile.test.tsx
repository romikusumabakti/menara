// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import { STATUS_DOT } from "@/components/issues-board";
import messages from "../messages/en.json";

vi.mock("@/i18n/navigation", () => ({
  Link: ({ href, children, ...rest }: React.ComponentProps<"a">) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const { ProfileOpenIssuesCard, ProfileProjectsCard } = await import(
  "@/web/routes/$locale/_app/-components/people/profile-lists"
);
type Issues = Parameters<typeof ProfileOpenIssuesCard>[0]["openIssues"];
type Projects = Parameters<typeof ProfileProjectsCard>[0]["projects"];

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

async function render(ui: React.ReactNode) {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () => {
    root.render(
      <IntlProvider locale="en" messages={messages}>
        {ui}
      </IntlProvider>
    );
  });
}

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const ISSUES = {
  total: 9,
  items: [
    {
      id: "i1",
      projectKey: "ACME",
      number: 7,
      title: "Fix the export",
      status: "in_progress",
      jiraKey: null,
    },
    {
      id: "i2",
      projectKey: "ACME",
      number: 8,
      title: "Mirrored task",
      status: "open",
      jiraKey: "BETA-7",
    },
  ],
} as unknown as Issues;

const PROJECTS = Array.from({ length: 10 }, (_, i) => ({
  id: `p${i}`,
  key: `P${i}`,
  name: `Project ${i}`,
})) as unknown as Projects;

describe("profile lists", () => {
  it("shows issue status as dot + label", async () => {
    await render(<ProfileOpenIssuesCard userId="u1" openIssues={ISSUES} />);
    const row = container.querySelector("li");
    const dot = row?.querySelector(
      `.${STATUS_DOT.in_progress.split(" ")[0]?.replace(/[:/[\]]/g, "\\$&")}`
    );
    expect(dot).not.toBeNull();
    expect(row?.textContent).toContain("In progress");
    expect(row?.querySelector("[data-slot=badge]")).toBeNull();
  });

  it("shows the Jira key of a mirrored issue, the Menara key otherwise", async () => {
    await render(<ProfileOpenIssuesCard userId="u1" openIssues={ISSUES} />);
    const rows = [...container.querySelectorAll("li")];
    expect(rows[0]?.textContent).toContain("ACME-7");
    expect(rows[1]?.textContent).toContain("BETA-7");
    expect(rows[1]?.textContent).not.toContain("ACME-8");
    expect(rows[1]?.querySelector("a")?.getAttribute("href")).toBe(
      "/ACME/issues/8"
    );
  });

  it("puts View all in the card header", async () => {
    await render(<ProfileOpenIssuesCard userId="u1" openIssues={ISSUES} />);
    const link = container.querySelector<HTMLElement>(
      "[data-slot=card-action] a[href='/issues?assignee=u1']"
    );
    expect(link).not.toBeNull();
    expect(link?.className).toContain("text-xs");
    expect(link?.className).not.toContain("underline");
  });

  it("styles Show all projects like View all", async () => {
    await render(<ProfileProjectsCard projects={PROJECTS} />);
    const summary = container.querySelector("summary");
    expect(summary?.className).toContain("text-xs");
    expect(summary?.className).toContain("text-muted-foreground");
    expect(summary?.className).not.toContain("underline");
  });
});
