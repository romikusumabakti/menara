// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import { afterEach, describe, expect, it, vi } from "vitest";
import messages from "../messages/en.json";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock("@/web/api/issues", () => ({ setIssueStatus: vi.fn() }));
vi.mock("@/i18n/navigation", () => ({
  Link: ({ href, children, ...rest }: React.ComponentProps<"a">) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));

const { MyIssuesList } = await import(
  "@/web/routes/$locale/_app/-components/home/my-issues-list"
);
type Item = Parameters<typeof MyIssuesList>[0]["items"][number];

(
  globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

const item = (
  n: number,
  status: string,
  canWrite: boolean,
  jiraKey: string | null = null
) =>
  ({
    id: `i${n}`,
    number: n,
    jiraKey,
    title: `Issue ${n}`,
    status,
    projectKey: "ACME",
    projectName: "ACME",
    canWrite,
  }) as unknown as Item;

describe("MyIssuesList", () => {
  it("gives every status control the same fixed width", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={messages}>
          <MyIssuesList
            items={[
              item(1, "open", true),
              item(2, "in_progress", true),
              item(3, "open", false),
            ]}
          />
        </IntlProvider>
      );
    });
    const rows = [...container.querySelectorAll("li")];
    expect(rows).toHaveLength(3);
    // The status control: the Select trigger, or the read-only status span
    // (Base UI also renders a hidden input after the trigger).
    const controls = rows.map(
      (li) =>
        li.querySelector<HTMLElement>("[data-slot=select-trigger]") ??
        (li.querySelector("a ~ span:last-of-type") as HTMLElement)
    );
    for (const control of controls) {
      expect(control.className).toContain("w-32");
    }
    const triggers = controls.filter((c) => c.tagName === "BUTTON");
    expect(triggers).toHaveLength(2);
    for (const trigger of triggers) {
      expect(trigger.className).toContain("justify-between");
    }
  });

  it("shows the Jira key of a mirrored issue and the Menara key of the rest", async () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () => {
      root.render(
        <IntlProvider locale="en" messages={messages}>
          <MyIssuesList
            items={[item(7, "open", true, "BETA-7"), item(12, "open", true)]}
          />
        </IntlProvider>
      );
    });
    const rows = [...container.querySelectorAll("li")];
    expect(rows[0]?.textContent).toContain("BETA-7");
    expect(rows[0]?.textContent).not.toContain("ACME-7");
    expect(rows[1]?.textContent).toContain("ACME-12");
    // The link still targets the Menara URL.
    expect(rows[0]?.querySelector("a")?.getAttribute("href")).toBe(
      "/ACME/issues/7"
    );
  });
});
